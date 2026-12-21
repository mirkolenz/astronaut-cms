import { useCallback, useSyncExternalStore } from "react";
import { useSidebar } from "@/client/components/ui/sidebar";

function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = matchMedia(query);

      list.addEventListener("change", onChange);

      return () => list.removeEventListener("change", onChange);
    },
    [query],
  );

  return useSyncExternalStore(subscribe, () => matchMedia(query).matches);
}

/** Whether the page has room for a second column, next to the sidebar if that is open. */
export function useIsWide(): boolean {
  const { isMobile, open } = useSidebar();

  return useMediaQuery(open && !isMobile ? "(min-width: 60rem)" : "(min-width: 44rem)");
}
