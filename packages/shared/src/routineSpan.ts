export const SLOW_ROUTINE_SPAN_NANOS = 10_000_000n;
export const SUB_MILLISECOND_SPAN_NANOS = 1_000_000n;

/** Keep one in 256 even for fast, successful routine work. */
export const keepRoutineSample = (spanId: string) => spanId.endsWith("00");

export const ROUTINE_ATTRIBUTE = "t3.trace.routine";
/** Marks high-volume bookkeeping spans the local trace file may sample. SQLite spans count without it. */
export const routineSpan = { [ROUTINE_ATTRIBUTE]: true } as const;

export const IMPORTANT_ATTRIBUTE = "t3.trace.important";
/** Marks spans that the local file tracer should keep even when they finish in under 1ms. */
export const importantSpan = { [IMPORTANT_ATTRIBUTE]: true } as const;
