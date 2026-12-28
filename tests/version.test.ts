import "@tests/fixtures/client";
import { expect, it, vi } from "vitest";
import { toast } from "@/client/components/ui/toast";
import { checkVersion } from "@/client/lib/version";
import { handle } from "@/server/handler";
import { ANSWER_HEADER, API_SESSION } from "@/shared/auth";

it("offers to reload once the server answers from another version", async () => {
  const add = vi.spyOn(toast, "add");
  const updated = new Response(null, { headers: { [ANSWER_HEADER]: "next" } });

  checkVersion(await handle(new Request(`http://localhost/cms${API_SESSION}`)));
  expect(add).not.toHaveBeenCalled();

  checkVersion(updated);
  checkVersion(updated);
  expect(add).toHaveBeenCalledOnce();
});
