/**
 * The one small-chip shape and the one fixed variable accent, shared by the
 * reference badges, the Prompt Writer's toolbar chips and the picker chips, so
 * no second copy drifts. Complete static class strings, as Tailwind sees them.
 */

/** A small chip's base shape; the horizontal padding differs per use. */
export const CHIP_BASE = 'h-6 gap-1 rounded-full text-2xs font-normal'

/** A small chip with even padding: the writer's setting chips and picker chips. */
export const CHIP_CLASS = `${CHIP_BASE} px-2`

/** A badge chip: its round icon sits close to the left edge (reference badges). */
export const BADGE_CHIP = `${CHIP_BASE} pr-2 pl-0.5`

/**
 * The one fixed accent for an in-prompt variable token (`{duration}`,
 * `{aspect_ratio}`): the semantic `info` token, never a media hue and never a
 * new one. The mention layer tints the text; a badge circles the icon.
 */
export const VARIABLE_MENTION = 'rounded-sm bg-info/10 text-info'
export const VARIABLE_CHIP = 'bg-info/10 text-info'