import { Injectable, Logger } from '@nestjs/common';
import * as path from 'node:path';
import * as fsp from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { AnalysisConfigService } from './analysis-config.service';
import { detectMime, splitAudioForSarvam } from './audio.util';
import {
  MalformedEvaluatorResponseError,
  SarvamAnalysisError,
  SarvamAuthError,
  SarvamRateLimitError,
  SarvamTimeoutError,
  SarvamTranscriptionError,
} from './errors';
import {
  parseLlmJsonObject,
  tryParseTruncatedJsonObject,
} from './llm-json.util';
import { sanitizeSummaryPlaintext } from './summary-text.util';
import {
  buildEvaluationPrompt,
  buildEvaluationRetryPrompt,
  buildSpeakerRolePrompt,
  buildSuggestionSystemPrompt,
  buildSummarySystemPrompt,
  evaluatorEvidenceLanguageInstruction,
  suggestionLanguageInstruction,
  summaryLanguageInstruction,
} from './prompts';
import { CoverageResult, DiarizedEntry, SttResult, TopicDict } from './types';

const STT_MAX_SEGMENT_SECONDS = 29; // Sarvam rejects anything that effectively exceeds 30s

interface FetchResult {
  status: number;
  text: string;
  headers: Headers;
  json(): any;
}

async function toFetchResult(res: Response): Promise<FetchResult> {
  const text = await res.text();
  return {
    status: res.status,
    text,
    headers: res.headers,
    json: () => JSON.parse(text),
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutSeconds: number,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return await toFetchResult(res);
  } finally {
    clearTimeout(timer);
  }
}

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/** Sarvam AI client layer — ported from call-analyzer/app/services/sarvam_client.py. */
@Injectable()
export class SarvamService {
  private readonly logger = new Logger(SarvamService.name);

  constructor(private readonly config: AnalysisConfigService) {}

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private authHeaders(): Record<string, string> {
    const key = this.config.sarvamApiKey;
    if (!key) {
      throw new SarvamAuthError(
        'SARVAM_API_KEY is not set. Add it to your .env file: SARVAM_API_KEY="your_key_here"',
      );
    }
    return { 'api-subscription-key': key };
  }

  private effectiveChatMaxTokens(): number {
    const configured = Math.max(1, this.config.sarvamChatMaxTokens);
    const cap = Math.max(1, this.config.sarvamChatMaxTokensCap);
    return Math.min(configured, cap);
  }

  private extractAllowedMaxTokens(detail: string | null): number | null {
    if (!detail) return null;
    const match = /maximum allowed.*?:\s*(\d+)/i.exec(detail);
    if (!match) return null;
    const value = parseInt(match[1], 10);
    return Number.isFinite(value) ? Math.max(value, 1) : null;
  }

  private safeChatDetail(data: any, context: string): string {
    let finishReason: string | undefined;
    try {
      finishReason = data?.choices?.[0]?.finish_reason;
    } catch {
      // ignore
    }
    const suffix = finishReason ? `; finish_reason=${finishReason}` : '';
    return `Sarvam chat returned no usable content during ${context}${suffix}.`;
  }

  private extractChatMessageContent(data: any, context: string): string {
    const choice = data.choices[0];
    const message = choice.message;
    const content = message?.content;

    if (typeof content === 'string' && content.trim()) {
      return content;
    }

    const reasoningContent = message?.reasoning_content;
    if (typeof reasoningContent === 'string' && reasoningContent.trim()) {
      try {
        parseLlmJsonObject(reasoningContent);
        return reasoningContent;
      } catch {
        if (choice.finish_reason === 'length') {
          // Reasoning models can burn their whole token budget "thinking" and get cut
          // off before emitting the final JSON. Try to salvage a partial object (e.g.
          // score already written, closing braces missing) before giving up.
          const salvaged = tryParseTruncatedJsonObject(reasoningContent);
          if (salvaged) {
            this.logger.warn(
              `Salvaged a truncated reasoning_content payload during ${context}.`,
            );
            return JSON.stringify(salvaged);
          }
          throw new MalformedEvaluatorResponseError(
            this.safeChatDetail(data, context),
          );
        }
        this.logger.debug(
          `Failed to parse reasoning_content during ${context}: ${reasoningContent.slice(0, 500)}`,
        );
        throw new SarvamAnalysisError(
          `Sarvam chat returned null content and non-JSON reasoning during ${context}.`,
          this.safeChatDetail(data, context),
        );
      }
    }

    if (choice.finish_reason === 'length') {
      throw new MalformedEvaluatorResponseError(
        this.safeChatDetail(data, context),
      );
    }

    throw new SarvamAnalysisError(
      `Sarvam chat returned null or empty content during ${context}.`,
      this.safeChatDetail(data, context),
    );
  }

  private retryAfterSeconds(response: FetchResult): number | null {
    const raw = response.headers.get('Retry-After');
    if (!raw) return null;
    const value = parseFloat(raw);
    return Number.isFinite(value) ? Math.max(value, 0.0) : null;
  }

  private async sleepBeforeRetry(
    response: FetchResult | null,
    attempt: number,
    reason: string,
  ): Promise<void> {
    let delay = response ? this.retryAfterSeconds(response) : null;
    if (delay === null) {
      delay = this.config.sarvamRetryBaseSeconds * 2 ** attempt;
    }
    this.logger.warn(
      `Sarvam ${reason}; retrying in ${delay.toFixed(1)}s (attempt ${attempt + 1}/${this.config.sarvamMaxRetries})`,
    );
    await sleep(delay);
  }

  /** Execute an HTTP call, retrying transient Sarvam failures (429, 500-504, timeouts) with backoff. */
  private async requestWithRetry(
    requestFn: () => Promise<FetchResult>,
    context: string,
  ): Promise<FetchResult> {
    let lastRateLimit: SarvamRateLimitError | null = null;
    let lastTimeout: Error | null = null;
    const maxRetries = this.config.sarvamMaxRetries;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let response: FetchResult;
      try {
        response = await requestFn();
      } catch (exc: any) {
        if (exc?.name === 'AbortError') {
          lastTimeout = exc;
          if (attempt < maxRetries - 1) {
            await this.sleepBeforeRetry(
              null,
              attempt,
              `timed out during ${context}`,
            );
            continue;
          }
          throw new SarvamTimeoutError(
            `Sarvam ${context} timed out after ${maxRetries} attempts: ${exc}`,
          );
        }
        if (attempt < maxRetries - 1) {
          await this.sleepBeforeRetry(
            null,
            attempt,
            `network error (${exc}) during ${context}`,
          );
          continue;
        }
        throw new SarvamTranscriptionError(
          `Network error while calling Sarvam ${context}.`,
          String(exc),
        );
      }

      if (response.status === 401) {
        throw new SarvamAuthError(response.text);
      }
      if (response.status === 429) {
        lastRateLimit = new SarvamRateLimitError(response.text);
        if (attempt < maxRetries - 1) {
          await this.sleepBeforeRetry(
            response,
            attempt,
            `rate limited during ${context}`,
          );
          continue;
        }
        throw lastRateLimit;
      }
      if ([500, 502, 503, 504].includes(response.status)) {
        if (attempt < maxRetries - 1) {
          let reasonDetail = `server error (HTTP ${response.status})`;
          if (
            response.text.includes('model_overloaded') ||
            response.text.includes('ASR model call failed')
          ) {
            reasonDetail = `model overloaded (HTTP 503: ${response.text.slice(0, 120)})`;
          }
          await this.sleepBeforeRetry(
            response,
            attempt,
            `${reasonDetail} during ${context}`,
          );
          continue;
        }
        return response;
      }
      return response;
    }

    if (lastRateLimit) throw lastRateLimit;
    if (lastTimeout) {
      throw new SarvamTimeoutError(
        `Sarvam ${context} timed out after ${maxRetries} attempts: ${lastTimeout}`,
      );
    }
    throw new SarvamTranscriptionError(
      `Sarvam ${context} failed after retries.`,
      null,
    );
  }

  private raiseForStatus(response: FetchResult, context: string): void {
    if (response.status === 401) {
      throw new SarvamAuthError(response.text);
    }
    if (response.status === 429) {
      throw new SarvamRateLimitError(response.text);
    }
    if ([500, 502, 503, 504].includes(response.status)) {
      const detail = response.text;
      let msg: string;
      if (
        detail.includes('model_overloaded') ||
        detail.includes('ASR model call failed')
      ) {
        msg = `Sarvam ${context} failed: Sarvam ASR model is currently overloaded (HTTP 503). Please retry in a few moments.`;
      } else {
        msg = `Sarvam ${context} returned HTTP ${response.status} (Service Unavailable).`;
      }
      throw new SarvamTranscriptionError(msg, detail);
    }
    if (response.status >= 400) {
      throw new SarvamTranscriptionError(
        `Sarvam ${context} returned HTTP ${response.status}`,
        response.text,
      );
    }
  }

  private extractPresignedUrl(obj: any): string | null {
    if (typeof obj === 'string') {
      const text = obj.trim();
      return text || null;
    }
    if (obj && typeof obj === 'object') {
      for (const key of ['file_url', 'url']) {
        const value = obj[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
        if (value && typeof value === 'object') {
          const nested = this.extractPresignedUrl(value);
          if (nested) return nested;
        }
      }
    }
    return null;
  }

  private isDurationLimitError(detail: string | null): boolean {
    if (!detail) return false;
    const s = detail.toLowerCase();
    return (
      (s.includes('30 seconds') || s.includes('30s')) &&
      (s.includes('maximum limit') || s.includes('exceeds'))
    );
  }

  // ---------------------------------------------------------------------------
  // Batch job API
  // ---------------------------------------------------------------------------

  private async createBatchJob(
    mode: 'transcribe' | 'translate' = 'transcribe',
    withDiarization = false,
    numSpeakers: number | null = null,
  ): Promise<string> {
    const jobParams: Record<string, unknown> = {
      model: this.config.sarvamSttModel,
      mode,
      ...(mode === 'transcribe' ? { language_code: 'unknown' } : {}),
    };
    if (withDiarization) {
      jobParams.with_diarization = true;
      if (numSpeakers !== null) jobParams.num_speakers = numSpeakers;
    }

    const doRequest = () =>
      fetchWithTimeout(
        this.config.sarvamBatchCreateUrl,
        {
          method: 'POST',
          headers: {
            ...this.authHeaders(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ job_parameters: jobParams }),
        },
        this.config.requestTimeoutSeconds,
      );

    const response = await this.requestWithRetry(
      doRequest,
      'Batch Job Creation',
    );
    this.raiseForStatus(response, 'Batch Job Creation');
    const data = response.json();
    const jobId = data.job_id;
    if (!jobId) {
      throw new SarvamTranscriptionError(
        'Batch job creation response missing job_id.',
        response.text,
      );
    }
    this.logger.log(`Created batch job: ${jobId}`);
    return jobId;
  }

  private async uploadFilesToBatch(
    jobId: string,
    audioPaths: string[],
  ): Promise<void> {
    const filenames = audioPaths.map((p) => path.basename(p));

    const doRequest = () =>
      fetchWithTimeout(
        this.config.sarvamBatchUploadFilesUrl,
        {
          method: 'POST',
          headers: {
            ...this.authHeaders(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ job_id: jobId, files: filenames }),
        },
        this.config.requestTimeoutSeconds,
      );

    const response = await this.requestWithRetry(
      doRequest,
      'Batch Upload-Files URL Request',
    );
    this.raiseForStatus(response, 'Batch Upload-Files URL Request');
    const uploadData = response.json();

    const uploadUrls: Record<string, unknown> = uploadData.upload_urls ?? {};
    if (!uploadUrls || Object.keys(uploadUrls).length === 0) {
      throw new SarvamTranscriptionError(
        'Batch upload-files response missing upload_urls.',
        JSON.stringify(uploadData),
      );
    }

    const pathMap = new Map(audioPaths.map((p) => [path.basename(p), p]));
    for (const [filename, presignedUrlObj] of Object.entries(uploadUrls)) {
      const audioPath = pathMap.get(filename);
      if (!audioPath) {
        this.logger.warn(
          `Presigned URL returned for unknown file: ${filename}`,
        );
        continue;
      }

      const presignedUrl = this.extractPresignedUrl(presignedUrlObj);
      if (!presignedUrl) {
        this.logger.warn(`Invalid presigned URL format for ${filename}`);
        continue;
      }

      const buffer = await fsp.readFile(audioPath);
      const putResponse = await fetch(presignedUrl, {
        method: 'PUT',
        body: buffer,
        headers: {
          'Content-Type': detectMime(audioPath),
          'x-ms-blob-type': 'BlockBlob',
        },
      });
      if (![200, 201, 204].includes(putResponse.status)) {
        const text = await putResponse.text();
        throw new SarvamTranscriptionError(
          `Presigned upload failed for ${filename} (HTTP ${putResponse.status}).`,
          text.slice(0, 500),
        );
      }
      this.logger.debug(
        `Uploaded ${filename} to batch job ${jobId} via presigned URL`,
      );
    }
  }

  private async startBatchJob(jobId: string): Promise<void> {
    const doRequest = () =>
      fetchWithTimeout(
        this.config.sarvamBatchStartUrl(jobId),
        { method: 'POST', headers: this.authHeaders() },
        this.config.requestTimeoutSeconds,
      );

    const response = await this.requestWithRetry(
      doRequest,
      `Batch Job Start (${jobId})`,
    );
    this.raiseForStatus(response, `Batch Job Start (${jobId})`);
    this.logger.log(`Started batch job: ${jobId}`);
  }

  private async pollBatchJob(
    jobId: string,
    maxWaitSeconds?: number,
  ): Promise<any> {
    const maxWait = maxWaitSeconds ?? this.config.batchMaxWaitSeconds;
    let elapsed = 0;

    while (elapsed < maxWait) {
      const doRequest = () =>
        fetchWithTimeout(
          this.config.sarvamBatchStatusUrl(jobId),
          { method: 'GET', headers: this.authHeaders() },
          this.config.requestTimeoutSeconds,
        );

      const response = await this.requestWithRetry(
        doRequest,
        `Batch Job Status (${jobId})`,
      );
      this.raiseForStatus(response, `Batch Job Status (${jobId})`);
      const data = response.json();
      const status = (data.job_state || data.status || '').toLowerCase();

      this.logger.debug(`Batch job ${jobId} status: ${status}`);

      if (status === 'completed') return data;
      if (status === 'failed' || status === 'error') {
        const error = data.error_message || data.error || 'Unknown error';
        throw new SarvamTranscriptionError(
          `Batch job ${jobId} failed.`,
          String(error),
        );
      }

      await sleep(this.config.batchPollIntervalSeconds);
      elapsed += this.config.batchPollIntervalSeconds;
    }

    throw new SarvamTimeoutError(
      `Batch job ${jobId} did not complete within ${maxWait} seconds.`,
    );
  }

  private async downloadBatchResults(
    jobId: string,
    filenames: string[],
  ): Promise<any[]> {
    const doRequest = () =>
      fetchWithTimeout(
        this.config.sarvamBatchDownloadUrl,
        {
          method: 'POST',
          headers: {
            ...this.authHeaders(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ job_id: jobId, files: filenames }),
        },
        this.config.requestTimeoutSeconds,
      );

    const response = await this.requestWithRetry(
      doRequest,
      'Batch Download-Files',
    );
    this.raiseForStatus(response, 'Batch Download-Files');
    const downloadData = response.json();

    const downloadUrls: Record<string, unknown> =
      downloadData.download_urls ?? {};
    const results: any[] = [];

    for (const filename of filenames) {
      const presignedUrlObj = downloadUrls[filename];
      const presignedUrl = this.extractPresignedUrl(presignedUrlObj);
      if (!presignedUrl) {
        this.logger.warn(`No download URL for ${filename}; skipping.`);
        continue;
      }
      try {
        const r = await fetch(presignedUrl);
        if (r.status === 200) {
          const text = await r.text();
          try {
            results.push(JSON.parse(text));
          } catch {
            results.push({ transcript: text.trim() });
          }
        } else {
          this.logger.warn(
            `Failed to download result for ${filename}: HTTP ${r.status}`,
          );
        }
      } catch (exc) {
        this.logger.warn(
          `Network error downloading result for ${filename}: ${exc}`,
        );
      }
    }

    return results;
  }

  /** Transcribe multiple audio chunks via a single Sarvam batch job (fewer REST calls). */
  private async transcribeBatchChunks(
    chunkPaths: string[],
    mode: 'transcribe' | 'translate',
    withDiarization = false,
    numSpeakers: number | null = null,
    maxPollSeconds?: number,
  ): Promise<SttResult> {
    const jobId = await this.createBatchJob(mode, withDiarization, numSpeakers);
    await this.uploadFilesToBatch(jobId, chunkPaths);
    await this.startBatchJob(jobId);
    const statusData = await this.pollBatchJob(jobId, maxPollSeconds);

    let outputFilenames: string[] = [];
    for (const detail of statusData.job_details ?? []) {
      for (const outFile of detail.outputs ?? []) {
        if (outFile.file_name) outputFilenames.push(outFile.file_name);
      }
    }

    if (outputFilenames.length === 0) {
      outputFilenames = chunkPaths.map((_, i) => `${i}.json`);
      this.logger.warn(
        `Batch job status missing job_details; inferring output filenames: ${outputFilenames}`,
      );
    }

    const results = await this.downloadBatchResults(jobId, outputFilenames);

    const transcriptParts: string[] = [];
    let languageCode: string | null = null;
    const allEntries: DiarizedEntry[] = [];

    for (const item of results) {
      const transcript = (item.transcript || '').trim();
      if (transcript) transcriptParts.push(transcript);
      if (languageCode === null) languageCode = item.language_code ?? null;

      const diarized = item.diarized_transcript ?? {};
      for (const entry of diarized.entries ?? []) {
        allEntries.push({
          transcript: entry.transcript || '',
          start_time_seconds: Number(entry.start_time_seconds ?? 0),
          end_time_seconds: Number(entry.end_time_seconds ?? 0),
          speaker_id: String(entry.speaker_id ?? '0'),
        });
      }
    }

    const result: SttResult = {
      transcript: transcriptParts.join(' ').trim(),
      language_code: languageCode,
    };
    if (withDiarization) {
      result.diarized_transcript = { entries: allEntries };
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Single-shot REST calls
  // ---------------------------------------------------------------------------

  private async transcribeOnce(
    audioPath: string,
    withDiarization = false,
    numSpeakers: number | null = null,
  ): Promise<any> {
    const doRequest = async () => {
      const buffer = await fsp.readFile(audioPath);
      const form = new FormData();
      form.append(
        'file',
        new Blob([buffer], { type: detectMime(audioPath) }),
        path.basename(audioPath),
      );
      form.append('model', this.config.sarvamSttModel);
      form.append('debug_mode', 'false');
      form.append('language_code', 'unknown');
      form.append('with_translation', 'false');
      if (withDiarization) {
        form.append('with_diarization', 'true');
        if (numSpeakers !== null)
          form.append('num_speakers', String(numSpeakers));
      }

      return fetchWithTimeout(
        this.config.sarvamTranscribeUrl,
        { method: 'POST', headers: this.authHeaders(), body: form },
        this.config.sttTimeoutSeconds,
      );
    };

    const response = await this.requestWithRetry(doRequest, 'STT');
    this.raiseForStatus(response, 'STT');

    try {
      return response.json();
    } catch (exc) {
      throw new SarvamTranscriptionError(
        'Sarvam STT returned non-JSON response.',
        response.text,
      );
    }
  }

  private async transcribeAndTranslateOnce(audioPath: string): Promise<any> {
    const doRequest = async () => {
      const buffer = await fsp.readFile(audioPath);
      const form = new FormData();
      form.append(
        'file',
        new Blob([buffer], { type: detectMime(audioPath) }),
        path.basename(audioPath),
      );
      form.append('model', this.config.sarvamSttModel);
      form.append('target_language_code', 'en-IN');
      form.append('debug_mode', 'false');

      return fetchWithTimeout(
        this.config.sarvamTranslateUrl,
        { method: 'POST', headers: this.authHeaders(), body: form },
        this.config.sttTimeoutSeconds,
      );
    };

    const response = await this.requestWithRetry(doRequest, 'STT-Translate');
    this.raiseForStatus(response, 'STT-Translate');

    try {
      return response.json();
    } catch {
      throw new SarvamTranscriptionError(
        'Sarvam STT-Translate returned non-JSON response.',
        response.text,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Chunked transcription helpers
  // ---------------------------------------------------------------------------

  private async transcribeChunkedAudio(
    chunkPaths: string[],
    transcribeFn: (p: string) => Promise<any>,
    batchMode: 'transcribe' | 'translate' = 'transcribe',
  ): Promise<SttResult> {
    if (this.config.sarvamUseBatchForChunks && chunkPaths.length > 1) {
      try {
        return await this.transcribeBatchChunks(chunkPaths, batchMode);
      } catch (exc) {
        if (
          exc instanceof SarvamTranscriptionError ||
          exc instanceof SarvamTimeoutError ||
          exc instanceof SarvamRateLimitError
        ) {
          this.logger.warn(
            `Batch STT failed for ${chunkPaths.length} chunks; falling back to per-chunk REST.`,
          );
        } else {
          throw exc;
        }
      }
    }

    const concurrency = Math.max(1, this.config.sarvamChunkConcurrency);
    if (concurrency === 1) {
      return this.transcribeChunksSequential(chunkPaths, transcribeFn);
    }
    return this.transcribeChunksParallel(chunkPaths, transcribeFn, concurrency);
  }

  /**
   * Sarvam diarizes each chunk independently, so raw `speaker_id` numbering is only
   * meaningful within one chunk — "Speaker 0" in chunk 3 is not necessarily the same
   * person as "Speaker 0" in chunk 1. Namespacing the id by chunk index (e.g. "2:0")
   * prevents that collision from silently merging two different people (or splitting
   * one person into two) once entries are concatenated across chunks; the speaker-role
   * resolver then classifies each namespaced id from its own turns rather than
   * inheriting the scrambled numbering.
   */
  private namespacedChunkEntries(
    result: any,
    chunkIndex: number,
    timeOffset: number,
  ): DiarizedEntry[] {
    const diarized = result.diarized_transcript ?? {};
    return (diarized.entries ?? []).map((entry: any) => ({
      transcript: entry.transcript || '',
      start_time_seconds: Number(entry.start_time_seconds ?? 0) + timeOffset,
      end_time_seconds: Number(entry.end_time_seconds ?? 0) + timeOffset,
      speaker_id: `${chunkIndex}:${String(entry.speaker_id ?? '0')}`,
    }));
  }

  private async transcribeChunksSequential(
    chunkPaths: string[],
    transcribeFn: (p: string) => Promise<any>,
    segmentSeconds = 29.0,
  ): Promise<SttResult> {
    const transcriptParts: string[] = [];
    let languageCode: string | null = null;
    const allEntries: DiarizedEntry[] = [];

    if (chunkPaths.length > 1) {
      this.logger.warn(
        `Transcribing ${chunkPaths.length} chunks sequentially; diarization is per-chunk, so speaker ids are namespaced by chunk index.`,
      );
    }

    for (let index = 0; index < chunkPaths.length; index++) {
      if (index > 0 && this.config.sarvamChunkDelaySeconds > 0) {
        await sleep(this.config.sarvamChunkDelaySeconds);
      }
      const result = await transcribeFn(chunkPaths[index]);
      const transcript = (result.transcript || '').trim();
      if (transcript) transcriptParts.push(transcript);
      if (languageCode === null) languageCode = result.language_code ?? null;

      const timeOffset = index * segmentSeconds;
      allEntries.push(
        ...this.namespacedChunkEntries(result, index, timeOffset),
      );
    }

    const result: SttResult = {
      transcript: transcriptParts.join(' ').trim(),
      language_code: languageCode,
    };
    if (allEntries.length) result.diarized_transcript = { entries: allEntries };
    return result;
  }

  private async transcribeChunksParallel(
    chunkPaths: string[],
    transcribeFn: (p: string) => Promise<any>,
    concurrency: number,
    segmentSeconds = 29.0,
  ): Promise<SttResult> {
    const resultsIndexed: [number, any][] = new Array(chunkPaths.length);
    let cursor = 0;

    if (chunkPaths.length > 1) {
      this.logger.warn(
        `Transcribing ${chunkPaths.length} chunks in parallel; diarization is per-chunk, so speaker ids are namespaced by chunk index.`,
      );
    }

    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= chunkPaths.length) return;
        const res = await transcribeFn(chunkPaths[idx]);
        resultsIndexed[idx] = [idx, res];
      }
    };

    const workers = Array.from(
      { length: Math.min(concurrency, chunkPaths.length) },
      () => worker(),
    );
    await Promise.all(workers);

    const transcriptParts: string[] = [];
    let languageCode: string | null = null;
    const allEntries: DiarizedEntry[] = [];

    for (const [idx, result] of resultsIndexed) {
      const transcript = (result.transcript || '').trim();
      if (transcript) transcriptParts.push(transcript);
      if (languageCode === null) languageCode = result.language_code ?? null;

      const timeOffset = idx * segmentSeconds;
      allEntries.push(
        ...this.namespacedChunkEntries(result, idx, timeOffset),
      );
    }

    const result: SttResult = {
      transcript: transcriptParts.join(' ').trim(),
      language_code: languageCode,
    };
    if (allEntries.length) result.diarized_transcript = { entries: allEntries };
    return result;
  }

  // ---------------------------------------------------------------------------
  // Public: Speech-to-Text (original language)
  // ---------------------------------------------------------------------------

  async transcribeAudio(audioPath: string): Promise<SttResult> {
    try {
      return await this.transcribeOnce(audioPath);
    } catch (exc) {
      if (
        !(exc instanceof SarvamTranscriptionError) ||
        !this.isDurationLimitError(exc.detail)
      ) {
        throw exc;
      }

      this.logger.log(
        `Audio exceeds 30s limit. Calling Sarvam separately for each chunk: ${path.basename(audioPath)}`,
      );

      const chunksDir = path.join(
        path.dirname(audioPath),
        `chunks_${path.basename(audioPath, path.extname(audioPath))}_${randomUUID().replace(/-/g, '')}`,
      );
      await fsp.mkdir(chunksDir, { recursive: true });
      try {
        const chunkPaths = await splitAudioForSarvam(
          this.config.ffmpegPath,
          audioPath,
          STT_MAX_SEGMENT_SECONDS,
          chunksDir,
        );
        return await this.transcribeChunkedAudio(
          chunkPaths,
          (p) => this.transcribeOnce(p),
          'transcribe',
        );
      } finally {
        await fsp
          .rm(chunksDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    }
  }

  /**
   * Call Sarvam STT and return diarized transcript.
   * Attempts fast REST STT first (3-8 seconds) before falling back to Batch API.
   */
  async transcribeAudioWithDiarization(audioPath: string): Promise<SttResult> {
    if (!this.config.enableDiarization) {
      return this.transcribeAudio(audioPath);
    }

    // 1. Attempt fast REST STT with diarization enabled first
    try {
      this.logger.log(
        `Attempting fast REST STT with diarization for ${path.basename(audioPath)} ...`,
      );
      const result = await this.transcribeOnce(
        audioPath,
        true,
        this.config.diarizationNumSpeakers,
      );
      const diarizedEntries = result.diarized_transcript?.entries ?? [];
      if (result.transcript || diarizedEntries.length) {
        this.logger.log(
          `Fast REST STT with diarization succeeded. transcript_len=${(result.transcript || '').length} diarized_entries=${diarizedEntries.length}`,
        );
        return result;
      }
    } catch (exc) {
      this.logger.warn(
        `Fast REST STT with diarization failed (${exc}); falling back to Batch STT API.`,
      );
    }

    // 2. Fallback to Batch STT API if REST STT fails or is unsupported for this audio
    try {
      const result = await this.transcribeBatchChunks(
        [audioPath],
        'transcribe',
        true,
        this.config.diarizationNumSpeakers,
        Math.max(90, this.config.batchMaxWaitSeconds),
      );
      this.logger.log(
        `Diarized batch STT succeeded. transcript_len=${(result.transcript || '').length} diarized_entries=${result.diarized_transcript?.entries.length ?? 0}`,
      );
      return result;
    } catch (exc) {
      this.logger.warn(
        `Diarized batch STT failed; falling back to chunked REST STT with diarization.`,
      );

      const chunksDir = path.join(
        path.dirname(audioPath),
        `chunks_diar_${path.basename(audioPath, path.extname(audioPath))}_${randomUUID().replace(/-/g, '')}`,
      );
      await fsp.mkdir(chunksDir, { recursive: true });
      try {
        const chunkPaths = await splitAudioForSarvam(
          this.config.ffmpegPath,
          audioPath,
          STT_MAX_SEGMENT_SECONDS,
          chunksDir,
        );

        const transcribeDiarizedChunk = (p: string) =>
          this.transcribeOnce(p, true, this.config.diarizationNumSpeakers);

        const result = await this.transcribeChunkedAudio(
          chunkPaths,
          transcribeDiarizedChunk,
          'transcribe',
        );
        this.logger.log(
          `Chunked REST STT with diarization succeeded. transcript_len=${(result.transcript || '').length} diarized_entries=${result.diarized_transcript?.entries.length ?? 0}`,
        );
        return result;
      } catch {
        this.logger.warn(
          'Chunked REST STT with diarization failed; falling back to flat transcribe.',
        );
        return await this.transcribeAudio(audioPath);
      } finally {
        await fsp
          .rm(chunksDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Public: Speech-to-Text-Translate (English normalisation)
  // ---------------------------------------------------------------------------

  async transcribeAndTranslate(audioPath: string): Promise<SttResult> {
    try {
      return await this.transcribeAndTranslateOnce(audioPath);
    } catch (exc) {
      if (
        !(exc instanceof SarvamTranscriptionError) ||
        !this.isDurationLimitError(exc.detail)
      ) {
        throw exc;
      }

      this.logger.log(
        `Audio exceeds 30s limit. Calling Sarvam separately for each chunk: ${path.basename(audioPath)}`,
      );

      const chunksDir = path.join(
        path.dirname(audioPath),
        `chunks_${path.basename(audioPath, path.extname(audioPath))}_${randomUUID().replace(/-/g, '')}`,
      );
      await fsp.mkdir(chunksDir, { recursive: true });
      try {
        const chunkPaths = await splitAudioForSarvam(
          this.config.ffmpegPath,
          audioPath,
          STT_MAX_SEGMENT_SECONDS,
          chunksDir,
        );
        return await this.transcribeChunkedAudio(
          chunkPaths,
          (p) => this.transcribeAndTranslateOnce(p),
          'translate',
        );
      } finally {
        await fsp
          .rm(chunksDir, { recursive: true, force: true })
          .catch(() => undefined);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Public: Chat Completions — evaluation / suggestions / summary
  // ---------------------------------------------------------------------------

  async evaluateCoverage(
    transcript: string,
    agentTranscript: string,
    questions: TopicDict[],
    suggestionLanguage: string | null = null,
    callContext: string | null = null,
    callType: string | null = null,
  ): Promise<CoverageResult[]> {
    const languageExtra =
      evaluatorEvidenceLanguageInstruction(suggestionLanguage);

    const failedCoverageResult = (
      parameterId: string,
      reason: string,
    ): CoverageResult => ({
      parameter_id: parameterId,
      score: 0,
      evidence_quote: null,
      evidence_timestamp: null,
      coaching_note: 'Retry evaluation; model returned insufficient output.',
      reasoning: reason,
      _failed: true,
    });

    const evaluateSingle = async (q: TopicDict): Promise<CoverageResult> => {
      let prompt = buildEvaluationPrompt({
        parameter_name: q.name || 'Topic',
        parameter_description: q.description || '',
        scoring_guide_json: q.scoring_guide_json || '{}',
        agent_transcript: agentTranscript,
        full_transcript: transcript,
        parameter_id: q.id,
        call_type: callType,
        call_context: callContext,
      });
      if (languageExtra) prompt += `\n\n${languageExtra}`;

      const prompts: [string, string][] = [
        [prompt, 'Evaluate the parameter according to the instructions.'],
        [
          `${prompt}\n\n${buildEvaluationRetryPrompt(q.id)}`,
          'Return only the final JSON object for this parameter.',
        ],
        [
          `Evaluate parameter "${q.name || q.id}": ${q.description}\nTranscript: ${agentTranscript || transcript}\n${buildEvaluationRetryPrompt(q.id)}`,
          'Return ONLY the JSON object with parameter_id, score, evidence_quote, evidence_timestamp, coaching_note, reasoning.',
        ],
      ];

      let lastRaw = '';
      for (let attempt = 1; attempt <= prompts.length; attempt++) {
        const [systemPrompt, userPrompt] = prompts[attempt - 1];
        try {
          const raw = await this.chatCompletion(
            systemPrompt,
            userPrompt,
            `coverage evaluation ${q.id}`,
          );
          lastRaw = raw;
          return parseLlmJsonObject(raw);
        } catch (exc) {
          const retryable =
            exc instanceof MalformedEvaluatorResponseError ||
            exc instanceof SarvamAnalysisError ||
            exc instanceof SyntaxError ||
            exc?.name === 'JsonExtractionError';
          if (retryable && attempt < prompts.length) {
            this.logger.warn(
              `Coverage evaluation attempt ${attempt} failed for ${q.id}; retrying with compact prompt (attempt ${attempt + 1}/${prompts.length}): ${exc}`,
            );
            continue;
          }

          if (lastRaw) {
            const salvaged = tryParseTruncatedJsonObject(lastRaw);
            if (salvaged && typeof salvaged.score === 'number') {
              this.logger.warn(
                `Coverage evaluation for ${q.id} salvaged a partial result from truncated output.`,
              );
              return {
                parameter_id: salvaged.parameter_id ?? q.id,
                score: salvaged.score,
                evidence_quote: salvaged.evidence_quote ?? null,
                evidence_timestamp: salvaged.evidence_timestamp ?? null,
                coaching_note:
                  salvaged.coaching_note ??
                  'Recovered from a truncated model response.',
                reasoning:
                  salvaged.reasoning ??
                  'Recovered from a truncated model response; some detail may be missing.',
              };
            }
            this.logger.debug(
              `Malformed evaluation result for ${q.id}: ${lastRaw.slice(0, 500)}`,
            );
          }

          this.logger.error(
            `Coverage evaluation failed for topic ${q.id} after ${attempt} attempt(s): ${exc}`,
          );
          return failedCoverageResult(
            q.id,
            this.describeEvaluationFailure(exc),
          );
        }
      }
      return failedCoverageResult(
        q.id,
        'Evaluation failed because the model response was truncated or empty.',
      );
    };

    const concurrency = Math.max(
      1,
      Math.min(this.config.evaluationConcurrency, 4),
    );
    return this.mapConcurrent(questions, evaluateSingle, concurrency);
  }

  private async mapConcurrent<T, R>(
    items: T[],
    fn: (item: T) => Promise<R>,
    concurrency: number,
  ): Promise<R[]> {
    if (items.length === 0) return [];
    const results: R[] = new Array(items.length);
    let index = 0;

    const worker = async () => {
      while (true) {
        const i = index++;
        if (i >= items.length) break;
        results[i] = await fn(items[i]);
      }
    };

    const workerCount = Math.min(concurrency, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results;
  }

  /** Turns the exception that ended coverage evaluation for a topic into an accurate,
   * user-facing explanation instead of a single generic "truncated" message. */
  private describeEvaluationFailure(exc: unknown): string {
    if (exc instanceof SarvamAuthError) {
      return 'Evaluation failed: could not authenticate with the AI evaluator.';
    }
    if (exc instanceof SarvamRateLimitError) {
      return 'Evaluation failed: the AI evaluator was rate-limited before it could respond.';
    }
    if (exc instanceof SarvamTimeoutError) {
      return 'Evaluation failed: the AI evaluator timed out before responding.';
    }
    if (exc instanceof MalformedEvaluatorResponseError) {
      return 'Evaluation failed because the model response was truncated or empty.';
    }
    if (
      exc instanceof SyntaxError ||
      (exc as any)?.name === 'JsonExtractionError'
    ) {
      return 'Evaluation failed: the model response was not valid JSON.';
    }
    return 'Evaluation failed due to an unexpected evaluator error.';
  }

  async generateSuggestions(
    transcript: string,
    missedQuestions: { id: string; text: string }[],
    suggestionLanguage: string | null = null,
  ): Promise<string[]> {
    if (!missedQuestions.length) return [];

    const langInstr = suggestionLanguageInstruction(suggestionLanguage);
    const systemPrompt = buildSuggestionSystemPrompt(langInstr);

    const userMessage =
      `TRANSCRIPT:\n${transcript}\n\n` +
      `MISSED TOPICS:\n` +
      missedQuestions.map((q) => `- ${q.text}`).join('\n') +
      `\n\nREMINDER: ${langInstr}`;

    const raw = await this.chatCompletion(
      systemPrompt,
      userMessage,
      'suggestions',
    );

    try {
      const parsed = parseLlmJsonObject(raw);
      return parsed.suggestions ?? [];
    } catch (exc) {
      throw new MalformedEvaluatorResponseError(`Raw: ${raw.slice(0, 300)}`);
    }
  }

  /**
   * Decides which anonymized speaker id in `turnsText` is the Agent. Returns null (never
   * throws) on any failure so the caller falls back to the deterministic heuristic —
   * this classification is an input to role assignment, not a step that should ever
   * fail the whole analysis.
   */
  async classifySpeakerRoles(
    turnsText: string,
    agentNameHint: string | null,
  ): Promise<{
    roles: Record<string, string>;
    confidence: number;
    reason?: string;
  } | null> {
    if (!turnsText) return null;

    const systemPrompt = buildSpeakerRolePrompt(turnsText, agentNameHint ?? '');

    try {
      const raw = await this.chatCompletion(
        systemPrompt,
        'Identify which speaker id is the Agent.',
        'speaker role classification',
      );
      const parsed = parseLlmJsonObject(raw);
      if (!parsed || typeof parsed.roles !== 'object' || !parsed.roles) {
        return null;
      }
      return {
        roles: parsed.roles,
        confidence:
          typeof parsed.confidence === 'number' ? parsed.confidence : 0,
        reason: parsed.reason ? String(parsed.reason) : undefined,
      };
    } catch (exc) {
      this.logger.warn(`Speaker role classification failed on Sarvam: ${exc}`);
      return null;
    }
  }

  async generateSummary(
    transcript: string,
    coveredCount: number,
    totalCount: number,
    suggestionLanguage: string | null = null,
  ): Promise<string> {
    const langInstr = summaryLanguageInstruction(suggestionLanguage);
    const systemPrompt = buildSummarySystemPrompt(langInstr);

    const userMessage =
      `TRANSCRIPT:\n${transcript}\n\n` +
      `COVERAGE: ${coveredCount}/${totalCount} topics were addressed.\n\n` +
      `REMINDER: ${langInstr}\n` +
      `Begin your summary directly — no English preamble, no labels, no JSON.`;

    const raw = await this.chatCompletion(systemPrompt, userMessage, 'summary');

    const hasScriptChars = (
      s: string,
      script: 'hindi' | 'gujarati' | 'english',
    ): boolean => {
      if (script === 'hindi') return /[ऀ-ॿ]/.test(s);
      if (script === 'gujarati') return /[઀-૿]/.test(s);
      return /[A-Za-z]/.test(s);
    };

    const sanitized = sanitizeSummaryPlaintext(raw, suggestionLanguage);

    if (!sanitized) {
      throw new SarvamAnalysisError(
        'Summary generation returned empty content after sanitization.',
        raw.slice(0, 300),
      );
    }

    if (suggestionLanguage) {
      const lang = suggestionLanguage.toLowerCase();
      let expect: 'hindi' | 'gujarati' | 'english' | null = null;
      if (lang === 'hindi') expect = 'hindi';
      else if (lang === 'gujarati') expect = 'gujarati';
      else if (lang === 'english') expect = 'english';

      if (expect && !hasScriptChars(sanitized, expect)) {
        throw new SarvamAnalysisError(
          `Summary did not appear to be in requested language: ${suggestionLanguage}`,
          sanitized.slice(0, 300),
        );
      }
    }

    return sanitized;
  }

  // ---------------------------------------------------------------------------
  // Internal: shared chat completion
  // ---------------------------------------------------------------------------

  private async chatCompletion(
    system: string,
    user: string,
    context: string,
  ): Promise<string> {
    const payload: Record<string, unknown> = {
      model: this.config.sarvamChatModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: this.effectiveChatMaxTokens(),
      temperature: 0.1,
    };

    const doRequest = () =>
      fetchWithTimeout(
        this.config.sarvamChatUrl,
        {
          method: 'POST',
          headers: {
            ...this.authHeaders(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        this.config.requestTimeoutSeconds,
      );

    let response: FetchResult;
    try {
      response = await this.requestWithRetry(doRequest, context);
    } catch (exc) {
      if (
        exc instanceof SarvamAuthError ||
        exc instanceof SarvamRateLimitError ||
        exc instanceof SarvamTimeoutError ||
        exc instanceof SarvamTranscriptionError
      ) {
        throw exc;
      }
      throw new SarvamAnalysisError(
        `Network error during ${context}.`,
        String(exc),
      );
    }

    const allowedMaxTokens = this.extractAllowedMaxTokens(response.text);
    if (
      response.status === 400 &&
      allowedMaxTokens !== null &&
      (payload.max_tokens as number) > allowedMaxTokens
    ) {
      this.logger.warn(
        `Sarvam rejected max_tokens=${payload.max_tokens} during ${context}; retrying with allowed limit ${allowedMaxTokens}`,
      );
      payload.max_tokens = allowedMaxTokens;
      try {
        response = await this.requestWithRetry(doRequest, context);
      } catch (exc) {
        throw new SarvamAnalysisError(
          `Network error during ${context}.`,
          String(exc),
        );
      }
    }

    if (response.status >= 400) {
      throw new SarvamAnalysisError(
        `Sarvam chat API returned HTTP ${response.status} during ${context}.`,
        response.text,
      );
    }

    try {
      const data = response.json();
      return this.extractChatMessageContent(data, context);
    } catch (exc) {
      if (
        exc instanceof MalformedEvaluatorResponseError ||
        exc instanceof SarvamAnalysisError
      )
        throw exc;
      throw new SarvamAnalysisError(
        `Unexpected response shape from Sarvam chat during ${context}.`,
        response.text.slice(0, 300),
      );
    }
  }
}
