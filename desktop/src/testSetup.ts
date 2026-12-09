import { beforeEach } from "vitest";
import { stubMemoryStorage } from "./v2/ui/memoryStorage.testkit";

// Cover module initialization as well as tests whose cleanup restores Node's inert storage.
stubMemoryStorage();
beforeEach(() => { stubMemoryStorage(); });
