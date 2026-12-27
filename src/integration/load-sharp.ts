import type Sharp from "sharp";

/** sharp, an optional peer dependency that astro installs by default. */
export async function loadSharp(): Promise<typeof Sharp> {
  try {
    return (await import("sharp")).default;
  } catch (cause) {
    throw new Error("sharp is missing, add it to the project's dependencies.", { cause });
  }
}
