import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import type { WrappedProgram, WrappedReport } from "@t3tools/shared/wrappedReport";
import type { CSSProperties } from "react";

import { CLAUDE_LOGO_PATH, OPENAI_LOGO_PATH } from "../logoPaths";
import type { Mark } from "./scene";

interface Look {
  readonly logo: Mark | null;
  /** Its colour on a dark slide and on a light one. */
  readonly dark: string;
  readonly light: string;
}

const CLAUDE_MARK: Mark = { x: 0, y: 0, w: 256, h: 257, paths: [{ d: CLAUDE_LOGO_PATH }] };
const OPENAI_MARK: Mark = {
  x: 100,
  y: 100,
  w: 411,
  h: 411,
  paths: [{ d: OPENAI_LOGO_PATH, fillRule: "evenodd" }],
};
const GEMINI_MARK: Mark = {
  x: 0,
  y: 0,
  w: 24,
  h: 24,
  paths: [
    {
      d: "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81",
    },
  ],
};
/** A chip, for a model whose maker T3 has no logo of. */
const MODEL_MARK: Mark = {
  x: 0,
  y: 0,
  w: 24,
  h: 24,
  paths: [
    {
      d: "M7 4h10a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3ZM9 9v6h6V9ZM8 1h2v2H8ZM14 1h2v2h-2ZM8 21h2v2H8ZM14 21h2v2h-2ZM1 8h2v2H1ZM1 14h2v2H1ZM21 8h2v2h-2ZM21 14h2v2h-2Z",
      fillRule: "evenodd",
    },
  ],
};

/** A provider's logo, or null when this build does not have it. */
function clientLogo(driver: string): Mark | null {
  const icon = getProviderClient(driver)?.icon;
  if (!icon) return null;
  const [x, y, w, h] = icon.viewBox.split(" ").map(Number);
  // Parts with a fill of their own are details that only a logo in full colour needs.
  return { x: x!, y: y!, w: w!, h: h!, paths: icon.paths.filter(({ fill }) => !fill) };
}

/* ── Who made a model ── */

const UNKNOWN_MAKER: Look = { logo: MODEL_MARK, dark: "#B7BDCC", light: "#4A5268" };

const MAKERS: Record<WrappedFamily, Look> = {
  claude: { logo: CLAUDE_MARK, dark: "#F08A5D", light: "#D2582B" },
  codex: { logo: OPENAI_MARK, dark: "#F4EFE6", light: "#10142A" },
  gemini: { logo: GEMINI_MARK, dark: "#6EA0FF", light: "#2F5BFF" },
  cursor: { logo: clientLogo("cursor"), dark: "#5CD6C0", light: "#0F766E" },
  kiro: { logo: clientLogo("kiro"), dark: "#B48CFF", light: "#7C3AED" },
  muse: { logo: clientLogo("muse"), dark: "#FF8DB8", light: "#BE185D" },
  opencode: UNKNOWN_MAKER,
  pi: UNKNOWN_MAKER,
  fx: UNKNOWN_MAKER,
  droid: UNKNOWN_MAKER,
  prime: UNKNOWN_MAKER,
  other: UNKNOWN_MAKER,
};

export const familyLogo = (family: WrappedFamily) => MAKERS[family].logo;
export const familyColor = (family: WrappedFamily, dark: boolean) =>
  MAKERS[family][dark ? "dark" : "light"];

/* ── Which program ran a prompt ── */

export interface Program extends Look {
  readonly id: WrappedProgram;
  /** Empty for `other`, which each place names itself. */
  readonly name: string;
}

interface KnownProgram {
  /** Overrides the provider client's label. */
  readonly name?: string;
  readonly logo?: Mark;
  readonly dark: string;
  readonly light: string;
}

/** In the order charts stack them. A driver not listed here gets a spare colour. */
const KNOWN_PROGRAMS: Readonly<Record<string, KnownProgram>> = {
  claudeAgent: { name: "Claude Code", logo: CLAUDE_MARK, dark: "#F08A5D", light: "#D2582B" },
  codex: { name: "Codex", logo: OPENAI_MARK, dark: "#F4EFE6", light: "#10142A" },
  gemini: { name: "Gemini", logo: GEMINI_MARK, dark: "#6EA0FF", light: "#2F5BFF" },
  cursor: { dark: "#5CD6C0", light: "#0F766E" },
  opencode: { name: "OpenCode", dark: "#F2C14E", light: "#8A5A00" },
  kiro: { dark: "#B48CFF", light: "#7C3AED" },
  muse: { dark: "#FF8DB8", light: "#BE185D" },
  pi: { dark: "#A5D86E", light: "#4D7C0F" },
  fx: { dark: "#7DD3FC", light: "#0369A1" },
  githubCopilot: { dark: "#D6A77A", light: "#7C4A1E" },
  acpRegistry: { dark: "#94A3FF", light: "#3730A3" },
  droid: { name: "Droid", dark: "#F0525A", light: "#A8120F" },
  "prime-agent": { name: "Prime", dark: "#F062F0", light: "#9D0F9D" },
};

const SPARE_COLORS: ReadonlyArray<Pick<Look, "dark" | "light">> = [
  { dark: "#C5D13B", light: "#5C6200" },
  { dark: "#F9A8D4", light: "#9D174D" },
  { dark: "#9AD1C2", light: "#17594A" },
  { dark: "#C9B8FF", light: "#5B21B6" },
];

const OTHERS: Program = { id: "other", name: "", logo: null, dark: "#8A90A0", light: "#8A90A0" };

type Families = NonNullable<WrappedReport["families"]>;
type Shares = NonNullable<Families[number]["shares"]>;

const knownProgram = (id: string) =>
  Object.hasOwn(KNOWN_PROGRAMS, id) ? KNOWN_PROGRAMS[id] : undefined;

export const programName = (id: WrappedProgram) =>
  knownProgram(id)?.name ?? getProviderClient(id)?.label ?? id;

/** Every program the periods have, in the order charts stack them. */
export function programsOf(families: Families): ReadonlyArray<Program> {
  const ids = new Set(families.flatMap(({ shares }) => (shares ? Object.keys(shares) : [])));
  const order = [
    ...Object.keys(KNOWN_PROGRAMS),
    ...[...ids].filter((id) => !Object.hasOwn(KNOWN_PROGRAMS, id) && id !== "other").sort(),
  ];
  let spare = 0;
  return [
    ...order
      .filter((id) => ids.has(id))
      .map((id): Program => {
        const known = knownProgram(id);
        const colors = known ?? SPARE_COLORS[spare++ % SPARE_COLORS.length]!;
        return {
          id,
          name: programName(id),
          logo: known?.logo ?? clientLogo(id),
          dark: colors.dark,
          light: colors.light,
        };
      }),
    ...(ids.has("other") ? [OTHERS] : []),
  ];
}

/** The programs a chart shows enough of to need a name. */
export const shownPrograms = (families: Families) =>
  programsOf(families).filter(({ id }) =>
    families.some(({ shares }) => (shares?.[id] ?? 0) >= 0.01),
  );

export const leadingProgram = (shares: Shares, programs: ReadonlyArray<Program>) =>
  programs.reduce((a, b) => ((shares[b.id] ?? 0) > (shares[a.id] ?? 0) ? b : a));

/** Who led each period, and how often that changed. Null when no known program led any. */
export function familyStory(families: NonNullable<WrappedReport["families"]>) {
  const programs = programsOf(families);
  const led = families.flatMap(({ start, shares }) => {
    const program = shares ? leadingProgram(shares, programs) : undefined;
    return program && program.id !== "other" ? [{ start, program }] : [];
  });
  if (led.length === 0) return null;
  const switches = led.filter(
    (entry, index) => index > 0 && entry.program !== led[index - 1]!.program,
  );
  const periodsLed = (program: Program) => led.filter((entry) => entry.program === program).length;
  const leaders = programs
    .filter((program) => periodsLed(program) > 0)
    .sort((a, b) => periodsLed(b) - periodsLed(a));
  return { programs, first: led[0]!.program, switches, leaders };
}

/** A logo in the colour and size of the text around it. */
export function Logo({
  logo,
  style,
}: {
  readonly logo: Mark | null;
  readonly style?: CSSProperties;
}) {
  if (!logo) return null;
  return (
    <svg
      viewBox={`${logo.x} ${logo.y} ${logo.w} ${logo.h}`}
      aria-hidden="true"
      fill="currentColor"
      style={{ width: "1em", height: "1em", flex: "none", ...style }}
    >
      {logo.paths.map(({ d, fillRule }) => (
        <path key={d} d={d} fillRule={fillRule} />
      ))}
    </svg>
  );
}
