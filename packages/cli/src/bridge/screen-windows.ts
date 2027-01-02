import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The whole screen of a Windows computer, seen from WSL: what is compiled there and the one command that runs as
 * administrator. native/screenview-windows/PROTOCOL.md says why each step is there. Nothing here starts anything.
 */
const sources = fileURLToPath(new URL("./native/screenview-windows/", import.meta.url));
const WINDOWS = "C:\\Windows", SYSTEM = `${WINDOWS}\\System32`, FRAMEWORK = `${WINDOWS}\\Microsoft.NET\\Framework64\\v4.0.30319`;
const PROGRAMS = "C:\\Program Files\\Phren";
const REFERENCES = ["System", "System.Core", "System.Drawing", "System.Windows.Forms", "System.Numerics", "System.Web.Extensions"];

/** All sources as one file, the same on every computer, so that one checksum says what was compiled. */
export async function screenProgramSource(folder = sources): Promise<{ text: string; sha256: string }> {
  const names = (await readdir(folder)).filter(name => /^[A-Za-z0-9]+\.cs$/.test(name)).sort();
  // `using` lines may stand in a namespace, so each file keeps its own.
  const parts = await Promise.all(names.map(async name => `// ${name}\nnamespace Phren\n{\n${(await readFile(path.join(folder, name), "utf8")).replace(/\r\n/g, "\n")}}\n`));
  // With its mark, so that Windows' compiler reads it as UTF-8 whatever the computer's language is.
  const text = `\ufeff${parts.join("")}`;
  return { text, sha256: createHash("sha256").update(text, "utf8").digest("hex") };
}

/** Words of Windows' compiler for the program; `out` and `source` as Windows names them. */
export const screenCompilerWords = (out: string, source: string): string[] =>
  ["/nologo", "/noconfig", "/platform:x64", "/target:winexe", "/unsafe", "/optimize", ...REFERENCES.map(name => `/r:${FRAMEWORK}\\${name}.dll`), `/out:${out}`, source];

export interface ScreenSwitchOn { source: string; sha256: string; user: string; id: string; mode: "view" | "control" }
/** Why the command stopped before its program could say so itself; written beside the program. */
export const SCREEN_SWITCH_ON_STOPS = { folder: "folder", surroundings: "surroundings", source: "source", compiler: "compiler" } as const;

/** Where the command puts things, and the pipe its program opens. */
export const screenSwitchOnPlaces = (id: string) => ({ folder: `${PROGRAMS}\\${id}`, program: `${PROGRAMS}\\${id}\\screenview.exe`, why: `${PROGRAMS}\\${id}\\why.txt`, pipe: `phren-screen-${id}` });

/**
 * The parameters for C:\Windows\System32\cmd.exe, raised. Everything in it is fixed but what is checked here, and it
 * starts only programs of Windows by their full path until the new one exists. `for /f` would start a second cmd with
 * the start commands of this user, so it is not used.
 */
export function screenSwitchOnCommand({ source, sha256, user, id, mode }: ScreenSwitchOn): string {
  if (!/^[A-Z]:\\[^"%!^&|<>*?\r\n]{1,200}$/.test(source) || !/^[0-9a-f]{64}$/.test(sha256) || !/^S-1-[0-9-]{5,180}$/.test(user) || !/^[0-9a-f]{32}$/.test(id) || mode !== "view" && mode !== "control") throw new Error("Cannot build the command from that.");
  const { folder, program, why, pipe } = screenSwitchOnPlaces(id);
  const code = `${folder}\\screenview.cs`, sum = `${folder}\\sum.txt`;
  const stop = (reason: keyof typeof SCREEN_SWITCH_ON_STOPS) => `((echo ${SCREEN_SWITCH_ON_STOPS[reason]})>"${why}"&exit 1)`;
  const clear = ["LIB", "LIBPATH", "CSC", "DEVPATH", "PSModulePath", "__COMPAT_LAYER"].map(name => `set "${name}="`);
  const steps = [
    `set "ComSpec=${SYSTEM}\\cmd.exe"`, `set "PATH=${SYSTEM}"`, `set "SystemRoot=${WINDOWS}"`, `set "windir=${WINDOWS}"`, ...clear,
    // A new folder each time; one that is there already was not made by this command.
    `(md "${folder}"||exit 1)`, `set "TEMP=${folder}"`, `set "TMP=${folder}"`,
    // .NET loads what these name into every program, also into one that runs as administrator. `set NAME` lists them by how they begin.
    ...["COR_", "COMPLUS_"].map(begin => `(set ${begin}>nul 2>nul&&${stop("surroundings")})`),
    `(copy /b /y "${source}" "${code}">nul||${stop("source")})`,
    `(${SYSTEM}\\certutil.exe -hashfile "${code}" SHA256>"${sum}"||${stop("source")})`,
    `(${SYSTEM}\\findstr.exe /x /i /c:${sha256} "${sum}">nul||${stop("source")})`,
    `(${FRAMEWORK}\\csc.exe ${screenCompilerWords(program, code).map(word => word.includes(" ") ? `"${word}"` : word).join(" ")}>nul||${stop("compiler")})`,
    `"${program}" switch-on ${user} ${pipe} ${mode}`,
  ];
  return `/d /v:off /s /c "${steps.join("&")}"`;
}
