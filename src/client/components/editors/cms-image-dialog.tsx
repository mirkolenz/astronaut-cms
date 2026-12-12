import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  useCellValue,
  usePublisher,
  imageDialogState$,
  saveImage$,
  closeImageDialog$,
  type SaveImageParameters,
} from "@mdxeditor/editor";
import { useEntryContext } from "@/client/lib/entry-context";
import config from "@/client/lib/config";
import { MediaPickerDialog } from "@/client/components/media-picker-dialog";
import { FormDialog } from "@/client/components/form-dialog";
import { AssetThumbnail } from "@/client/components/editors/asset-thumbnail";
import { Button } from "@/client/components/ui/button";
import { Input } from "@/client/components/ui/input";
import { Field, FieldGroup, FieldLabel } from "@/client/components/ui/field";
import { DialogFooter, DialogHeader, DialogTitle } from "@/client/components/ui/dialog";
import { markdownImageUrl, type MediaLocation } from "@/shared/media";

type ImageValues = Omit<SaveImageParameters, "file">;

/** MDXEditor's image dialog: the image picked from the media library, with its alt text and title. */
export function CmsImageDialog() {
  const state = useCellValue(imageDialogState$);
  const saveImage = usePublisher(saveImage$);
  const closeDialog = usePublisher(closeImageDialog$);

  if (state.type === "inactive") return null;

  return (
    <ImageForm
      key={state.type === "editing" ? state.nodeKey : "new"}
      initial={state.type === "editing" ? state.initialValues : {}}
      onSave={saveImage}
      onCancel={closeDialog}
    />
  );
}

// A new image is picked first, then described. Another file for an image keeps its alt text, title and size.
function ImageForm({
  initial,
  onSave,
  onCancel,
}: {
  initial: ImageValues;
  onSave: (image: ImageValues) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const entryFile = useEntryContext();
  const [image, setImage] = useState(initial);
  const [picking, setPicking] = useState(!initial.src);
  const altId = useId();
  const titleId = useId();

  const handleSelect = (location: MediaLocation) => {
    setImage({ ...image, src: markdownImageUrl(location, config.media, entryFile) });
    setPicking(false);
  };

  return (
    <>
      <MediaPickerDialog
        open={picking}
        kind="image"
        onSelect={handleSelect}
        onCancel={() => (image.src ? setPicking(false) : onCancel())}
      />
      <FormDialog open={!picking} onCancel={onCancel}>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSave(image);
          }}
        >
          <DialogHeader>
            <DialogTitle>{t(($) => $.editors.blocks.image)}</DialogTitle>
          </DialogHeader>
          <div className="flex items-center gap-3">
            <AssetThumbnail src={image.src} className="size-16 rounded border border-border" />
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{image.src}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => setPicking(true)}>
              {t(($) => $.common.replace)}
            </Button>
          </div>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={altId}>{t(($) => $.editors.altText)}</FieldLabel>
              <Input
                id={altId}
                value={image.altText ?? ""}
                onChange={(event) => setImage({ ...image, altText: event.target.value })}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={titleId}>{t(($) => $.editors.imageTitle)}</FieldLabel>
              <Input
                id={titleId}
                value={image.title ?? ""}
                onChange={(event) => setImage({ ...image, title: event.target.value })}
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel}>
              {t(($) => $.common.cancel)}
            </Button>
            <Button type="submit">{t(($) => $.common.save)}</Button>
          </DialogFooter>
        </form>
      </FormDialog>
    </>
  );
}
