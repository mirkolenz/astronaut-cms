import files from "virtual:astronaut-cms/files";
import { assetResolver } from "@/site/resolve";

/** Resolve a file to its public URL. Pass the entry's filePath as base for a relative path. */
export const resolveFile = assetResolver("file", files);
