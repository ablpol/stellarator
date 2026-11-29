/**
 * A job is a run with a deadline (`RunInput.job`): it works until its time or its money ends, so a
 * step count does not stop it. The competing harnesses on Terminal-Bench show no clock, and over
 * half of their failed trials end at the time limit.
 */
export const JOB_MAX_STEPS = 1000

/**
 * A job's clock, in the note that follows the person's message. The work habits end with "otherwise
 * say what is left"; in a job that read as leave to stop with time unused (measured 2026-11-12).
 */
export function jobNote(minutes: number): string {
  const time = minutes === 1 ? '1 minute' : `${minutes} minutes`
  return `This run can work for about ${time}. What is in place when the time ends is the result, and stopping early gains nothing: while time is left, keep working on any part that is not done or not checked.`
}

/** What a job reads once, when 80% of its time, steps or money is used (the loop's `wrapUpNote`). */
export const JOB_WRAP_UP =
  'Most of what this run may use is spent. Finish what is closest to done, check that the result is in place and works, and start nothing new.'

/**
 * A job's second look (the loop's `finishCheck`): what the model reads the first time it says it
 * is done. Terminus 2 asks twice, KIRA and LangChain hand back a checklist; this is ours.
 */
export const JOB_FINISH_CHECK =
  'Before this is done, read the request again. For each thing it asks for (every name, path, format and value), check now with your tools that it is in place and works the way the person will use it, and that nothing you did after you last checked it removed, renamed or changed it. Stop anything you started that should not keep running, and leave running what they will need. If something is missing, unfinished or fails, keep working on it and check again: while time is left, a part that is not done is yours to finish, not to list. If all of it holds, say what you checked.'

/**
 * A job's verdict on its own report (the loop's `verdict`): asked aside after each report that
 * follows the finish check, of the whole conversation, and kept nowhere. In two runs of 89
 * Terminal-Bench tasks no trial ended at its time limit, and half of the second run's failed
 * trials said in their own report that the result was not right or not checked, most with over a
 * quarter of their time left (measured 2026-11-28). No other harness on that chart sends such a job
 * back.
 */
export const JOB_VERDICT_REQUEST =
  'For the harness, not for the person: judge the report you just gave against the request. Call no tool and answer with one word. UNFINISHED if any part of what was asked is missing, fails, misses a target the request states, or is unchecked though you could still check it from here. DONE otherwise.'

/** What a job reads when that verdict is "unfinished" and a fifth of the run or more is left. */
export const JOB_SEND_BACK =
  'Asked aside, you judged that report as not of finished work, and this run is not over. Do not stop there: go back to the part that is missing, failing or unchecked and work on it with your tools; where the way you tried is exhausted, try another. Report again when it holds. If a part cannot be done or checked from this machine at all, say exactly why in that report.'

/** The clock a sent-back job reads: whole minutes, never more than there are. */
export function minutesLeft(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000))
  return `About ${minutes === 1 ? '1 minute of this run is' : `${minutes} minutes of this run are`} left.`
}
