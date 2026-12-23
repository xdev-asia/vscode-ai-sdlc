import { createHash, randomUUID } from 'node:crypto';
import type { DefaultSkill } from './default-skills';
import type { Memento } from './host-types';
import { workflowText } from './workflow';

export const squadTools = {
  xdev_squad_ask: { name: 'Ask xDev Squad', reference: 'xdevSquadAsk' },
  xdev_squad_plan: { name: 'Manage xDev Squad Plan', reference: 'xdevSquadPlan' },
  xdev_sdlc: { name: 'xDev SDLC Workflow', reference: 'xdevSdlc' }
} as const;
type Tool = keyof typeof squadTools;

export interface Skill {
  id: string;
  name: string;
  description?: string;
  instructions: string;
  enabled: boolean;
}

interface Customizations {
  skills: Skill[];
  disabledTools: Tool[];
  /** Content hash of each skill (by name) at the last folder sync, for three-way merges. */
  syncBase?: Record<string, string>;
  lastSync?: { time: number; folder: string; summary: string };
  /** Names of the default skills this workspace was given, so one the user deleted is not added again. */
  seeded?: string[];
}

const storageKey = 'squadCustomizations.v1';
const sharedMark = 'squadLibraryShared.v1';
export const skillNameLimit = 80;
export const skillInstructionsLimit = 8_000;
export const skillDescriptionLimit = 200;
export const skillLimit = 40;

export class SquadCustomizations {
  private writes = Promise.resolve();

  constructor(private readonly storage: Memento) {}

  read(): Customizations {
    return this.storage.get<Customizations>(storageKey) ?? { skills: [], disabledTools: [] };
  }

  /**
   * Whether the state file of the project was there at an earlier sync with the team. The mark is in that file: when the file is lost or
   * damaged, the mark is gone with the skills and notes, and nobody takes them for deleted.
   */
  sharedBefore(): boolean {
    return this.storage.get<boolean>(sharedMark) === true;
  }

  async markShared(): Promise<void> {
    if (!this.sharedBefore()) await this.storage.update(sharedMark, true);
  }

  /** Enabled skills for text API prompts, cut to a fixed character budget. */
  activeSkills(budget = 12_000): Pick<Skill, 'name' | 'instructions'>[] {
    let used = 0;
    return this.read().skills.filter(skill => skill.enabled).flatMap(({ name, instructions }) => {
      if (used + instructions.length > budget) return [];
      used += instructions.length;
      return [{ name, instructions }];
    });
  }

  enabledSkills(): Skill[] {
    return this.read().skills.filter(skill => skill.enabled);
  }

  requireTool(tool: Tool): void {
    if (this.read().disabledTools.includes(tool)) {
      throw new Error(`${squadTools[tool].name} is disabled in this workspace. Open xDev Squad → Skills & Tools to enable it.`);
    }
  }

  setTool(id: unknown, enabled: unknown): Promise<void> {
    if (typeof id !== 'string' || !Object.hasOwn(squadTools, id) || typeof enabled !== 'boolean') {
      throw new Error('Choose an xDev tool.');
    }
    const tool = id as Tool;
    return this.update(state => {
      state.disabledTools = state.disabledTools.filter(candidate => candidate !== tool);
      if (!enabled) state.disabledTools.push(tool);
    });
  }

  saveSkill(input: Record<string, unknown>): Promise<void> {
    const name = workflowText(input.name, skillNameLimit, 'a skill name');
    const instructions = workflowText(input.instructions, skillInstructionsLimit, 'skill instructions');
    if (/[\r\n]/.test(name) || typeof input.enabled !== 'boolean') throw new Error('Enter a single-line skill name.');
    const description = typeof input.description === 'string' ? input.description.replace(/\s+/g, ' ').trim() : '';
    if (description.length > skillDescriptionLimit) throw new Error(`Keep the description under ${skillDescriptionLimit} characters.`);
    const enabled = input.enabled;
    return this.update(state => {
      if (state.skills.some(candidate => candidate.id !== input.id && candidate.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('Another skill already uses this name.');
      }
      if (input.id) {
        const skill = state.skills.find(candidate => candidate.id === input.id);
        if (!skill) throw new Error('This skill is no longer available.');
        Object.assign(skill, { name, description, instructions, enabled });
      } else {
        if (state.skills.length >= skillLimit) throw new Error(`A workspace can store up to ${skillLimit} skills.`);
        state.skills.push({ id: randomUUID(), name, description, instructions, enabled });
      }
    });
  }

  /**
   * Merges the skills of a folder into the list as it is at this moment: the sync of the operations web and a person change it too.
   * What both sides agree on is recorded by `recordSync`, once the folder has the outcome.
   */
  async mergeSync<T extends { skills: Skill[] }>(merge: (state: Customizations) => T): Promise<T> {
    let outcome: T | undefined;
    await this.update(state => {
      outcome = merge(state);
      state.skills = outcome.skills.slice(0, skillLimit);
    });
    return outcome!;
  }

  /** Records a sync with the folder: its line, and the merge base when there is a new one. */
  recordSync(lastSync: Customizations['lastSync'], syncBase?: Record<string, string>): Promise<void> {
    return this.update(state => {
      if (syncBase) state.syncBase = syncBase;
      state.lastSync = lastSync;
    });
  }

  /**
   * Adds the default skills this workspace has not been given yet, and returns how many. With `again`, also
   * those the user deleted. A skill of the same name is left as it is.
   */
  /**
   * Adds the defaults this workspace lacks, and brings a default whose text the user never changed up to date. A default
   * the user deleted is added again only with `again`. Resolves how many skills were added and how many were updated.
   */
  addDefaults(defaults: readonly DefaultSkill[], again = false): Promise<{ added: number; updated: number }> {
    let added = 0;
    let updated = 0;
    return this.update(state => {
      const seeded = new Set(state.seeded ?? []);
      for (const { replaces, ...skill } of defaults) {
        const given = seeded.has(skill.name);
        seeded.add(skill.name);
        const existing = state.skills.find(candidate => candidate.name.toLowerCase() === skill.name.toLowerCase());
        if (existing) {
          if (replaces?.includes(createHash('sha256').update(existing.instructions.trim()).digest('hex'))) {
            existing.description = skill.description;
            existing.instructions = skill.instructions;
            updated++;
          }
          continue;
        }
        if ((given && !again) || state.skills.length >= skillLimit) continue;
        state.skills.push({ id: randomUUID(), ...skill, enabled: true });
        added++;
      }
      state.seeded = [...seeded];
    }).then(() => ({ added, updated }));
  }

  /** Replaces the skill list after a sync with the operations web. The folder sync keeps its own base. */
  replaceSkills(skills: Skill[]): Promise<void> {
    return this.update(state => { state.skills = skills.slice(0, skillLimit); });
  }

  removeSkill(id: unknown): Promise<void> {
    return this.update(state => { state.skills = state.skills.filter(skill => skill.id !== id); });
  }

  private update(change: (state: Customizations) => void): Promise<void> {
    const pending = this.writes.then(async () => {
      const state = structuredClone(this.read());
      change(state);
      await this.storage.update(storageKey, state);
    });
    this.writes = pending.catch(() => undefined);
    return pending;
  }
}
