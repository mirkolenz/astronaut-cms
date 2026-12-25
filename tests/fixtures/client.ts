import { setConfig } from "@/client/lib/config";
import { client } from "@tests/fixtures/server";

// As in bootstrap, the MDX editor reads the component registry when its module loads.
setConfig(client);
