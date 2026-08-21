import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { ValidationError } from './errors';
import { Rubric } from './types';

/** Loads and caches the static rubric JSON files. Ported from call-analyzer/app/services/rubrics.py. */
@Injectable()
export class RubricsService {
  private readonly logger = new Logger(RubricsService.name);
  private rubrics: Rubric[] = [];
  private rubricIndex: Map<string, Rubric> = new Map();
  /** rubric.team_type.toLowerCase() -> rubric, so callers can pass "qa" instead of "qa_v1". */
  private aliasIndex: Map<string, Rubric> = new Map();
  private loaded = false;

  private load(): void {
    const baseDir = path.join(process.cwd(), 'rubrics');
    const rubricFiles = fs.existsSync(baseDir)
      ? fs.readdirSync(baseDir).filter((file) => file.endsWith('.json'))
      : ['sales_rubric.json', 'support_rubric.json', 'qa_rubric.json'];
    const loaded: Rubric[] = [];
    const index = new Map<string, Rubric>();
    const aliasIndex = new Map<string, Rubric>();

    for (const filename of rubricFiles) {
      const filepath = path.join(baseDir, filename);
      if (!fs.existsSync(filepath)) {
        this.logger.warn(`Rubric file not found: ${filepath}`);
        continue;
      }

      try {
        const raw = fs.readFileSync(filepath, 'utf-8');
        const rubric = JSON.parse(raw) as Rubric;

        const totalWeight = (rubric.parameters ?? []).reduce(
          (sum, p) => sum + p.weight,
          0,
        );
        if (Math.abs(totalWeight - 100.0) > 0.01) {
          this.logger.warn(
            `Weights for rubric ${rubric.rubric_id} do not sum to 100 (sum: ${totalWeight})`,
          );
        }

        loaded.push(rubric);
        index.set(rubric.rubric_id, rubric);

        if (rubric.team_type) {
          const aliasKey = rubric.team_type.toLowerCase();
          const existing = aliasIndex.get(aliasKey);
          if (!existing || (rubric.version ?? '') > (existing.version ?? '')) {
            if (existing) {
              this.logger.warn(
                `Multiple rubrics share team_type "${rubric.team_type}" ` +
                  `(${existing.rubric_id}, ${rubric.rubric_id}); alias "${aliasKey}" ` +
                  `resolves to the higher version.`,
              );
            }
            aliasIndex.set(aliasKey, rubric);
          }
        }
      } catch (e) {
        this.logger.error(`Failed to load rubric ${filename}: ${e}`);
      }
    }

    this.rubrics = loaded;
    this.rubricIndex = index;
    this.aliasIndex = aliasIndex;
    this.loaded = true;
  }

  getAllRubrics(): Rubric[] {
    if (!this.loaded) this.load();
    return this.rubrics;
  }

  getRubric(rubricId: string): Rubric | undefined {
    if (!this.loaded) this.load();
    const key = rubricId.toLowerCase();
    return (
      this.rubricIndex.get(rubricId) ??
      this.rubricIndex.get(key) ??
      this.aliasIndex.get(key)
    );
  }

  /**
   * Canonicalises caller-supplied rubric ids (e.g. "qa" or "qa_v1") to their
   * unique rubric_id. Throws ValidationError — instead of the old silent
   * skip — when an id matches nothing, so a typo becomes a 400 rather than
   * an analysis quietly missing its rubric questions.
   */
  resolveRubricIds(ids: string[]): string[] {
    if (!this.loaded) this.load();
    const resolved: string[] = [];
    for (const rid of ids) {
      const rubric = this.getRubric(rid);
      if (!rubric) {
        const known = this.rubrics.map((r) => r.rubric_id).join(', ');
        throw new ValidationError(
          `Unknown rubric "${rid}". Known rubrics: ${known}`,
        );
      }
      if (!resolved.includes(rubric.rubric_id)) {
        resolved.push(rubric.rubric_id);
      }
    }
    return resolved;
  }
}
