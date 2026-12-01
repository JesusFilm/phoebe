import { DEFAULT_PIPELINE_NAME, resolveConfig } from "./config-schema.ts";
import { selectPipeline } from "./pipeline.ts";
import { setResolvedConfig } from "./resolved-config.ts";
import { config as sampleUserConfig } from "../.phoebe/phoebe.config.ts";

setResolvedConfig(selectPipeline(resolveConfig(sampleUserConfig), DEFAULT_PIPELINE_NAME));
