import { useTranslation } from "react-i18next";
import {
  idIssue,
  libraryPathIssue,
  repoMediaWriteIssue,
  slugId,
  unsupportedAssetName,
  type PathIssue,
} from "@/shared/validation";
import { mediaPathIssue, overlongSegment } from "@/shared/paths";

/** Whether a name is already in use. */
type Taken = (value: string) => boolean;

/** Why a typed path is refused, in the editor's language, or null when it is accepted. */
export function usePathRefusal() {
  const { t } = useTranslation();

  const message = (issue: PathIssue | null, value: string, taken?: Taken): string | null => {
    switch (issue) {
      case "empty":
        return t(($) => $.validation.empty);
      case "characters":
        return t(($) => $.validation.characters);
      case "nestedCharacters":
        return t(($) => $.validation.nestedCharacters);
      case "absolute":
        return t(($) => $.validation.absolute);
      case "segments":
        return t(($) => $.validation.segments);
      case "length":
        return t(($) => $.validation.length);
      case "type":
        return t(($) => $.validation.type);
      case "assetName":
        return t(($) => $.validation.mediaFilename);
      case null:
        return taken?.(value) ? t(($) => $.validation.exists, { name: value }) : null;
    }
  };

  return {
    /**
     * An entry id, which may nest folders when `nested`. In a glob collection
     * astro slugs the file's name into the id, so only an id that is its own slug is the one saved.
     */
    id: (
      value: string,
      { nested, slugged }: { nested: boolean; slugged: boolean },
      taken?: Taken,
    ) => {
      const issue = idIssue(value, nested);
      const slug = !issue && slugged ? slugId(value) : value;

      if (slug !== value) return t(($) => $.validation.slug, { id: slug });

      return message(issue, value, taken);
    },
    /** A media library path, which may nest folders ("2026/summer"). */
    media: (value: string, taken?: Taken) =>
      message(
        unsupportedAssetName(value)
          ? "assetName"
          : (mediaPathIssue(value) ?? (overlongSegment(value) ? "length" : null)),
        value,
        taken,
      ),
    /** A new name for the file `from` of a library with `extensions`, visible and of a type it takes. */
    rename: (
      from: string,
      value: string,
      extensions: readonly string[] | null,
      repo: boolean,
      taken?: Taken,
    ) =>
      message(
        (repo ? repoMediaWriteIssue(value, extensions, from) : null) ??
          libraryPathIssue(value, extensions),
        value,
        taken,
      ),
  };
}
