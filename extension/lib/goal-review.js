// Pure helpers behind the popup's "yesterday's progress" review card.
// Lives outside popup.js so the test suite can drive it in Node without
// pulling popup.js's `document.getElementById` / `main()` side effects.

// Local-time YYYY-MM-DD for a Date. Matches focus-tracker's todayKey
// shape but lives here independently so the popup bundle doesn't have
// to import the entire focus-tracker module.
export function todayLocal(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Pure decision helper: should the morning review card render given
// (a) the user's settings, (b) the count of completed-but-not-deleted
// goals, and (c) today's local-time date string?
//
// Truth table:
//   * 0 completed goals          → false (nothing to review)
//   * lastGoalReviewDate === today → false (already acknowledged today)
//   * lastGoalReviewDate null OR < today → true
//
// Anything that pushes future behavior changes (snooze duration,
// per-goal-type review, etc.) should land in this function so the
// rendering code stays a thin DOM wrapper.
export function shouldRenderGoalReviewCard(settings, completedCount, today) {
  if (!completedCount || completedCount <= 0) return false;
  const last = settings && settings.lastGoalReviewDate;
  if (!last) return true;
  return last !== today && last < today;
}

// "Clear all" action: delete every completed goal, stamp today as the
// review date so the card doesn't fire again until tomorrow.
export async function goalReviewClearAll(storage, today) {
  await storage.deleteCompletedGoals();
  await storage.setSettings({ lastGoalReviewDate: today });
}

// "Remind tomorrow" action: stamp today as the review date without
// touching the goals. The card is suppressed until tomorrow's local
// midnight crosses, where lastGoalReviewDate < today flips true again.
export async function goalReviewSnooze(storage, today) {
  await storage.setSettings({ lastGoalReviewDate: today });
}
