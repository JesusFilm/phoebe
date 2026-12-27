import { enableCompileCache, flushCompileCache } from "node:module";

const FLUSH_AFTER_LOAD_MS = 10_000;

const { searchParams } = new URL(import.meta.url);
enableCompileCache(searchParams.get("dir") ?? undefined);
setTimeout(flushCompileCache, Number(searchParams.get("flushMs") ?? FLUSH_AFTER_LOAD_MS)).unref();
