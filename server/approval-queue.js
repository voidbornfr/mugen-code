/**
 * The app shows one approval popup at a time. Parallel tool calls wait here for
 * their turn, so no request is lost or answered by another one's click.
 */
export function createApprovalQueue() {
  let last = Promise.resolve()
  return function enqueue(show) {
    const result = last.then(show)
    last = result.catch(() => {})
    return result
  }
}
