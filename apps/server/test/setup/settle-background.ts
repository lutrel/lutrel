import { afterEach } from "vitest";
import { backgroundSettled } from "../../src/util/background";

// A write still running when the next test truncates the tables deadlocks with it.
afterEach(backgroundSettled);
