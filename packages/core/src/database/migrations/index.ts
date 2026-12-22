// ABOUTME: Static ordered registry of all SQLite database migrations.
// ABOUTME: Bundled builds (bun build) cannot scan import.meta.dir at runtime, so migrations are imported statically.

import type { Database } from "../database";
import * as m001 from "./001-simplified-schema";
import * as m002 from "./002-persistent-storage";
import * as m003 from "./003-fix-action-type-constraint";
import * as m004 from "./004-action-last-run-message";
import * as m005 from "./005-autodeploy";
import * as m006 from "./006-deployments";
import * as m007 from "./007-sleep-wake";
import * as m008 from "./008-deployment-steps";
import * as m009 from "./009-container-metrics";
import * as m010 from "./010-compose-sites";
import * as m011 from "./011-custom-domains";
import * as m012 from "./012-custom-domains-array";
import * as m013 from "./013-build-sources";
import * as m014 from "./014-deploy-groups";
import * as m015 from "./015-site-databases";
import * as m016 from "./016-performance-indexes";
import * as m017 from "./017-api-tokens";
import * as m018 from "./018-pageviews";
import * as m019 from "./019-site-analytics";

export interface MigrationEntry {
  name: string;
  up: (db: Database) => void;
  /** Table-rebuild migrations require PRAGMA foreign_keys = OFF outside the transaction. */
  disableForeignKeys?: boolean;
}

export const MIGRATIONS: readonly MigrationEntry[] = [
  { name: "001-simplified-schema", up: m001.up },
  { name: "002-persistent-storage", up: m002.up },
  { name: "003-fix-action-type-constraint", up: m003.up, disableForeignKeys: true },
  { name: "004-action-last-run-message", up: m004.up },
  { name: "005-autodeploy", up: m005.up },
  { name: "006-deployments", up: m006.up },
  { name: "007-sleep-wake", up: m007.up, disableForeignKeys: true },
  { name: "008-deployment-steps", up: m008.up },
  { name: "009-container-metrics", up: m009.up },
  { name: "010-compose-sites", up: m010.up, disableForeignKeys: true },
  { name: "011-custom-domains", up: m011.up, disableForeignKeys: true },
  { name: "012-custom-domains-array", up: m012.up, disableForeignKeys: true },
  { name: "013-build-sources", up: m013.up, disableForeignKeys: true },
  { name: "014-deploy-groups", up: m014.up },
  { name: "015-site-databases", up: m015.up },
  { name: "016-performance-indexes", up: m016.up },
  { name: "017-api-tokens", up: m017.up },
  { name: m018.name, up: m018.up },
  { name: m019.name, up: m019.up },
];
