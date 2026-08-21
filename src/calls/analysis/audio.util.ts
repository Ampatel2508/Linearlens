import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import { SarvamTranscriptionError } from './errors';

const MIME_MAP: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.mp4': 'audio/mp4',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

export function detectMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

function execFileAsync(
  command: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { maxBuffer: 1024 * 1024 * 16 },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as any).code === 'number'
            ? (error as any).code
            : error
              ? 1
              : 0;
        resolve({
          code,
          stdout: stdout?.toString() ?? '',
          stderr: stderr?.toString() ?? '',
        });
      },
    );
  });
}

async function ffmpegSplitAudio(
  ffmpegPath: string,
  inputPath: string,
  outDir: string,
  segmentSeconds: number,
  fmt: 'mp3' | 'wav',
): Promise<string[]> {
  let ext: string;
  let outputPattern: string;
  let cmd: string[];

  if (fmt === 'mp3') {
    ext = 'mp3';
    outputPattern = path.join(outDir, 'chunk_%05d.mp3');
    cmd = [
      '-y',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-vn',
      '-f',
      'segment',
      '-segment_time',
      String(segmentSeconds),
      '-reset_timestamps',
      '1',
      '-c:a',
      'libmp3lame',
      '-q:a',
      '4',
      outputPattern,
    ];
  } else {
    ext = 'wav';
    outputPattern = path.join(outDir, 'chunk_%05d.wav');
    cmd = [
      '-y',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-vn',
      '-f',
      'segment',
      '-segment_time',
      String(segmentSeconds),
      '-reset_timestamps',
      '1',
      '-c:a',
      'pcm_s16le',
      '-ar',
      '16000',
      '-ac',
      '1',
      outputPattern,
    ];
  }

  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await execFileAsync(ffmpegPath, cmd);
  } catch (exc: any) {
    if (exc?.code === 'ENOENT') {
      throw new SarvamTranscriptionError(
        'Audio is longer than 30 seconds and ffmpeg is required to split it.',
        'ffmpeg was not found on PATH. Install ffmpeg and retry.',
      );
    }
    throw exc;
  }

  if (result.code !== 0) {
    const err = (result.stderr || result.stdout || '').trim().slice(0, 1000);
    throw new SarvamTranscriptionError(
      'Failed to split audio with ffmpeg.',
      `ffmpeg rc=${result.code}. ${err}`,
    );
  }

  const files = await fsp.readdir(outDir);
  const chunks = files
    .filter((f) => f.startsWith('chunk_') && f.endsWith(`.${ext}`))
    .sort()
    .map((f) => path.join(outDir, f));

  if (chunks.length === 0) {
    throw new SarvamTranscriptionError(
      'ffmpeg did not produce any audio chunks.',
      'Unable to split audio into <=30s segments.',
    );
  }

  return chunks;
}

/**
 * Split audio into <=30s chunks. Prefers mp3 (smaller uploads), falls back to wav.
 */
export async function splitAudioForSarvam(
  ffmpegPath: string,
  audioPath: string,
  segmentSeconds: number,
  outDir: string,
): Promise<string[]> {
  await fsp.mkdir(outDir, { recursive: true });

  try {
    try {
      return await ffmpegSplitAudio(
        ffmpegPath,
        audioPath,
        outDir,
        segmentSeconds,
        'mp3',
      );
    } catch (exc) {
      if (exc instanceof SarvamTranscriptionError) {
        return await ffmpegSplitAudio(
          ffmpegPath,
          audioPath,
          outDir,
          segmentSeconds,
          'wav',
        );
      }
      throw exc;
    }
  } catch (exc) {
    await fsp
      .rm(outDir, { recursive: true, force: true })
      .catch(() => undefined);
    throw exc;
  }
}

export async function saveTempBytes(
  tempDir: string,
  content: Buffer,
  filename: string,
): Promise<string> {
  await fsp.mkdir(tempDir, { recursive: true });
  const suffix = path.extname(filename || 'upload');
  const tempPath = path.join(
    tempDir,
    `${randomUUID().replace(/-/g, '')}${suffix}`,
  );
  await fsp.writeFile(tempPath, content);
  return tempPath;
}

export async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fsp.rm(filePath, { force: true });
  } catch {
    // best-effort cleanup only
  }
}

export function makeTempSubdir(baseDir: string, prefix: string): string {
  return path.join(baseDir, `${prefix}_${randomUUID().replace(/-/g, '')}`);
}

export function tmpBase(): string {
  return os.tmpdir();
}

export { fs, fsp, path };
