// Skill-Profile der Projekte: Stand aus settings.json und Schreiben nach settings.local.json.
import { t } from "./i18n.ts";
import { notices } from "./notices.svelte.ts";
import { projects, type Repo } from "./projects.svelte.ts";
import { settings } from "./settings.ts";
import { emptyProject, migrateNamespace, pkey, profileFor, sync, touched, type ProjectSkills, type SkillStore } from "./skills.ts";

export const skillState = $state({ store: { profiles: {}, kindProfiles: {}, projects: {} } as SkillStore });

export async function loadSkills() {
  const stored: SkillStore = {
    profiles: (await settings.get<SkillStore["profiles"]>("skillProfiles")) ?? {},
    kindProfiles: (await settings.get<SkillStore["kindProfiles"]>("kindProfiles")) ?? {},
    projects: (await settings.get<SkillStore["projects"]>("projectSkills")) ?? {},
  };
  skillState.store = migrateNamespace(stored);
  // settings.local.json follows on the next sync (terminal start)
  if (JSON.stringify(skillState.store) !== JSON.stringify(stored)) await saveSkills();
}

async function saveSkills() {
  const s = $state.snapshot(skillState.store);
  await Promise.all([
    settings.set("skillProfiles", s.profiles),
    settings.set("kindProfiles", s.kindProfiles),
    settings.set("projectSkills", s.projects),
  ]);
}

// Pro Projekt nacheinander, jeweils mit dem Stand beim Start: sonst ueberholt ein alter Sync einen neuen.
const syncQueue = new Map<string, Promise<unknown>>();

/** Ergebnis in settings.local.json der Projekte schreiben; Fehler nur melden. */
export async function syncSkills(paths: string[]) {
  const run = (p: string) => {
    const next = (syncQueue.get(pkey(p)) ?? Promise.resolve())
      .then(() => sync($state.snapshot(skillState.store), p, projects.repos.find((r) => r.path === p)?.kind))
      .then(() => "", (e) => `${p}: ${e}`);
    syncQueue.set(pkey(p), next);
    return next;
  };
  const errs = await Promise.all(paths.map(run));
  const msg = errs.filter(Boolean).join("\n");
  if (msg) notices.skillNotice = t("Skills nicht geschrieben: {msg}", { msg });
}

export async function setProjectSkills(path: string, ps: ProjectSkills) {
  skillState.store.projects[pkey(path)] = ps;
  await saveSkills();
  await syncSkills([path]);
}

export async function saveProfiles(next: SkillStore) {
  const paths = touched($state.snapshot(skillState.store), next, projects.repos);
  // Betroffene gelten ab jetzt als verwaltet, sonst bleibt nach Entfernen des Profils der alte Stand liegen.
  for (const p of paths) next.projects[pkey(p)] ??= emptyProject();
  skillState.store = next;
  await saveSkills();
  await syncSkills(paths);
}

export const profileName = (repo: Repo) =>
  profileFor(skillState.store.projects[pkey(repo.path)], repo.kind, skillState.store.kindProfiles);
