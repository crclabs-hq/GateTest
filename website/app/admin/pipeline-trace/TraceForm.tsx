"use client";

/**
 * The trace form: two fields and the submit. It owns no state; the page holds
 * the values and the request (a trace is a POST the page makes).
 */

export function TraceForm({
  repoUrl,
  liveUrl,
  loading,
  onRepo,
  onLive,
  onSubmit,
}: {
  repoUrl: string;
  liveUrl: string;
  loading: boolean;
  onRepo: (v: string) => void;
  onLive: (v: string) => void;
  onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
}) {
  const setRepoUrl = onRepo;
  const setLiveUrl = onLive;
  const handleSubmit = onSubmit;
  return (
        <form
          onSubmit={handleSubmit}
          className="rounded-xl border border-gray-200 bg-white shadow-sm p-4 sm:p-6 space-y-4 mb-6"
        >
          <div>
            <label htmlFor="repoUrl" className="block text-xs uppercase tracking-wider text-gray-600 font-semibold mb-1.5">
              Repo URL
            </label>
            <input
              id="repoUrl"
              name="repoUrl"
              type="text"
              required
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder="https://github.com/owner/repo"
              className="w-full px-3 py-2 bg-white border border-gray-300 text-gray-900 placeholder:text-gray-400 rounded-lg text-sm focus:outline-none focus:border-[var(--gt-admin-sky)]"
            />
          </div>
          <div>
            <label htmlFor="liveUrl" className="block text-xs uppercase tracking-wider text-gray-600 font-semibold mb-1.5">
              Live URL
            </label>
            <input
              id="liveUrl"
              name="liveUrl"
              type="text"
              required
              value={liveUrl}
              onChange={(e) => setLiveUrl(e.target.value)}
              placeholder="https://example.com"
              className="w-full px-3 py-2 bg-white border border-gray-300 text-gray-900 placeholder:text-gray-400 rounded-lg text-sm focus:outline-none focus:border-[var(--gt-admin-sky)]"
            />
          </div>
          <button
            type="submit"
            disabled={loading || !repoUrl.trim() || !liveUrl.trim()}
            className="w-full sm:w-auto px-5 py-2.5 btn-primary font-semibold rounded-lg text-sm disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2"
          >
            {loading && (
              <span
                aria-hidden="true"
                className="inline-block w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin"
              />
            )}
            {loading ? "Tracing…" : "Trace pipeline"}
          </button>
        </form>
  );
}
