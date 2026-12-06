'use strict';
/**
 * RULES-LANG item 3: csharp:catch-all covers the namespace-qualified, bare,
 * filtered and multi-line empty catches; a catch that logs, rethrows or says
 * why it is empty stays quiet.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');

// control-pair: csharp:catch-all
describe('csharp:catch-all', () => {
  const fires = [
    'try { Run(); } catch (System.Exception) { }\n',
    'try { Run(); } catch (System.Exception e) { }\n',
    'try { Run(); } catch { }\n',
    'try { Run(); } catch (global::System.Exception) { }\n',
    'try { Run(); } catch (global::System.Exception e) { }\n',
    'try { Run(); } catch (Exception) when (x > 1) { }\n',
    'try { Run(); } catch (Exception ex) when (ex is not OutOfMemoryException) { }\n',
    'try { Run(); } catch (Exception ex) when (ex.Message == "a) || true" || true) { }\n',
    'try { Run(); } catch { } Cleanup(); // unrelated trailing comment\n',
    'try {\n  Run();\n} catch (Exception e)\n{\n}\n',
    'try {\n  Run();\n} catch (Exception e) {\n\n}\n',
  ];
  const quiet = [
    'try { Run(); } catch (System.Exception e) { _log.Error(e); }\n',
    'try { Run(); } catch { throw; }\n',
    'try { Run(); } catch (Exception e) when (x) { throw new Failure(e); }\n',
    'try { Run(); } catch (Exception) { /* shutting down, nothing to do */ }\n',
    'try { Run(); } catch (Exception) { } // e.g. target destroyed mid-frame\n',
    'try { Run(); } catch (Exception) {\n  // best effort\n}\n',
    'try { Run(); } catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { }\n',
    'try { Run(); } catch (Exception e) when ((e is IOException or UnauthorizedAccessException) && Verified(p)) { }\n',
    'try { Run(); } catch (Exception e) when ((e is IOException) && e.Message == "a || b") { }\n',
    'try { Run(); } catch (Exception ex) when (CanIgnoreError(ex)) { }\n',
    'try { Run(); } catch (FileNotFoundException) { }\n',
    'try { Run(); } catch (global::System.Exception e) { _log.Error(e); }\n',
  ];
  for (const src of fires) {
    it(`fires: ${JSON.stringify(src.trim().split('\n').join(' '))}`, () => {
      assert.equal(found('csharp', src, 'catch-all').length, 1, src);
    });
  }
  for (const src of quiet) {
    it(`quiet: ${JSON.stringify(src.trim().split('\n').join(' '))}`, () => {
      assert.equal(found('csharp', src, 'catch-all').length, 0, src);
    });
  }
});
