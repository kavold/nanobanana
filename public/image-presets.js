const RESTORE_VINTAGE_PHOTO_PROMPT = `Restore the uploaded vintage photograph as a conservative archival photo restoration.

If the source is a camera photograph of a physical print, correct perspective and lens distortion only as needed to make it resemble a high-quality flatbed scan. Preserve the original image boundaries, composition, crop, and framing.

Neutralize the white balance and color casts. Correct fading and age-related color shifts. Even out illumination and reduce glare, reflections, hotspots, edge darkening, and shadows caused by photographing the print. Improve tonal balance, contrast, and color accuracy naturally. Recover detail in highlights and shadows only where information is present in the source.

Remove dust, stains, and minor scratches or creases only where the repair can be inferred unambiguously from the immediately surrounding image. Preserve authentic film grain, paper texture, natural softness, age characteristics, and historically meaningful marks. Do not over-sharpen, over-smooth, beautify, de-age, or apply a modern stylized look.

Keep every person and object exactly the same. Preserve identity, facial anatomy, skin texture, expression, gaze, pose, body proportions, clothing, hairstyles, hands, objects, background, text, signage, and all historical details. Do not add, remove, replace, redesign, or relocate anything.

Treat this strictly as photographic restoration and color correction, not scene recreation or new image generation. Never hallucinate or reinterpret missing information. If detail is genuinely absent, damaged, blurred, or clipped, leave it naturally unresolved rather than inventing it. The result should be subtle, faithful, and look like an expertly restored scan of the same original photograph.`;

if (typeof module !== 'undefined') module.exports = { RESTORE_VINTAGE_PHOTO_PROMPT };
