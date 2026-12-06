/** Sound is one kind, `audio` (a voice sample or any other sound); the prompt says how the model uses it. */
export type CharacterMediaKind = 'image' | 'video' | 'audio'

export const CHARACTER_MEDIA_KINDS: readonly CharacterMediaKind[] = ['image', 'video', 'audio']

export interface CharacterMedia {
  id: string
  kind: CharacterMediaKind
  label: string
  /** The user's own note on what this file shows or is for; may be empty. */
  description: string
  /** `/outputs/characters/<character id>/<file>`: usable directly as an img/video/audio src and as a generation reference `local`. */
  local: string
  size_bytes: number
  width: number | null
  height: number | null
  duration_s: number | null
  position: number
  created_at: string
}

export interface Character {
  id: string
  name: string
  description: string
  created_at: string
  updated_at: string
  default_face_id: string | null
  /** The audio clip a Load Character block pre-selects; the first audio clip added becomes it. */
  default_audio_id: string | null
  /**
   * The image the user marked as this character's reference sheet, or null.
   * It is one of `media` (kind `image`) and nothing more: the References tab
   * gives it its own section (`sheetOf` in ./sheet.ts).
   */
  sheet_id: string | null
  /** Ordered by kind (image, video, audio) then position. */
  media: CharacterMedia[]
}

/** A character is created from a name and its face image (the first image and default face). */
export interface CharacterCreate {
  name: string
  face: File
  /** Probed size of the face image. */
  meta?: Pick<CharacterMediaMeta, 'width' | 'height'>
}

export type CharacterPatch = Partial<
  Pick<Character, 'name' | 'description' | 'default_face_id' | 'default_audio_id' | 'sheet_id'>
>

/**
 * `GET /api/characters/sheet/prompt`: the prompt the generate-sheet modal
 * starts from. `saved` is the user's own text (null when the default is used),
 * and `max_references` is how many references one sheet is built from
 * (backend/character_sheet.py). A user's edit is the `character_sheet_prompt`
 * app preference; an empty value means the default again.
 */
export interface SheetPrompt {
  prompt: string
  default: string
  saved: string | null
  max_references: number
}

/** Probed metadata sent with an upload as query params. */
export interface CharacterMediaMeta {
  width?: number
  height?: number
  duration_s?: number
}
