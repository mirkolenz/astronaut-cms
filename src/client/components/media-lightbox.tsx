import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { basename } from "pathe";
import { DialogClose, DialogTitle } from "@/client/components/ui/dialog";
import { FormDialog } from "@/client/components/form-dialog";
import { IconButton } from "@/client/components/icon-button";
import { useRetained } from "@/client/hooks/use-retained";
import { mediaUrl } from "@/client/lib/media";
import { mediaKind, type MediaLibraryId } from "@/shared/media";
import type { MediaFile } from "@/shared/types";

interface MediaLightboxProps {
  library: MediaLibraryId;
  file: MediaFile | null;
  onCancel: () => void;
}

/** A library image, video or audio file at full size, playable where it plays. */
export function MediaLightbox({ library, file, onCancel }: MediaLightboxProps) {
  const { t } = useTranslation();
  const shown = useRetained(file);

  return (
    <FormDialog
      open={file !== null}
      // As wide as the file itself, so it is centered and a click beside it closes.
      className="w-fit border-none bg-transparent p-0 ring-0 shadow-none sm:max-w-[90vw]"
      onCancel={onCancel}
    >
      {shown && (
        <>
          <DialogTitle className="sr-only">
            {t(($) => $.media.preview, { name: basename(shown.path) })}
          </DialogTitle>
          <Preview library={library} file={shown} />
          {/* Filled, so it shows on any image. */}
          <DialogClose
            render={
              <IconButton
                label={t(($) => $.common.close)}
                variant="secondary"
                size="icon-sm"
                className="absolute end-2 top-2"
              />
            }
          >
            <X />
          </DialogClose>
        </>
      )}
    </FormDialog>
  );
}

function Preview({ library, file }: { library: MediaLibraryId; file: MediaFile }) {
  const src = mediaUrl(library, file);

  switch (mediaKind(file.path)) {
    case "video":
      return (
        <video src={src} controls autoPlay className="max-h-[calc(100dvh-2rem)] max-w-[90vw]" />
      );
    case "audio":
      return <audio src={src} controls autoPlay className="w-[min(32rem,90vw)]" />;
    default:
      return (
        <img src={src} alt="" className="max-h-[calc(100dvh-2rem)] max-w-[90vw] object-contain" />
      );
  }
}
