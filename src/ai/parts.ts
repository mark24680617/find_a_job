/** A prompt fragment. Media is inlined as a data URL: `data:<mime>;base64,<data>`. */
export type Part = { text: string } | { media: { url: string; contentType: string } }
