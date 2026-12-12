import { useState } from "react";

/** Whether the media at `url` failed to load, kept by its URL so another one is tried again. */
export function useLoadFailure(url: string | undefined) {
  const [failed, setFailed] = useState<string>();

  return { failed: !url || url === failed, onError: () => setFailed(url) };
}
