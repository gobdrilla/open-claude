/** Map key of a working directory: Windows paths ignore case and slash direction. */
export const dirKey = (p: string) => {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^([a-z]:|\/\/)/i.test(s) ? s.toLowerCase() : s;
};

/** Whether `key` goes away with the project `gone`; a directory that another project in `projects` contains stays. */
export const droppedWith = (key: string, gone: string, projects: string[]) => {
  const inside = (p: string) => key === p || key.startsWith(p + "/");
  return inside(gone) && !projects.some((p) => p !== gone && inside(p));
};
