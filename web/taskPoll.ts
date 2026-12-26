import type { Task } from './editor/tasks'

const interval = 8000

function sameTasks(a: Task[] | undefined, b: Task[]) {
  // Version and site identity matter even when the visible labels are unchanged.
  return a?.length === b.length && a.every((task, i) => {
    const other = b[i]
    return task.id === other.id && task.pageId === other.pageId &&
      task.instanceId === other.instanceId && task.version === other.version &&
      task.title === other.title && task.text === other.text && task.excerpt === other.excerpt &&
      task.live === other.live &&
      task.checked === other.checked && task.taskState === other.taskState &&
      task.taskDate === other.taskDate && task.remindAt === other.remindAt
  })
}

export function nextTaskUpdate(tasks: Task[], now: number) {
  const tomorrow = new Date(now)
  tomorrow.setHours(24, 0, 0, 0)
  let next = tomorrow.getTime()
  for (const task of tasks) {
    if (task.checked || task.taskState === 'cancelled' || !task.remindAt) continue
    const due = Date.parse(task.remindAt)
    if (due > now && due < next) next = due
  }
  return next
}

export function taskPoll(
  read: (signal: AbortSignal) => Promise<Task[]>, update: (tasks: Task[]) => void,
  failed: () => void, visible: () => boolean,
) {
  let previous: Task[] | undefined
  let delay = interval
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: Promise<void> | undefined
  let controller: AbortController | undefined
  let paused = false, stopped = false

  function schedule() {
    if (!paused && !stopped) timer = setTimeout(poll, delay)
  }
  function poll() {
    if (visible()) void refresh()
    else schedule()
  }
  function refresh() {
    if (paused || stopped || pending) return pending
    clearTimeout(timer)
    controller = new AbortController()
    const { signal } = controller
    pending = read(signal).then(tasks => {
      if (signal.aborted) return
      if (sameTasks(previous, tasks)) delay = Math.min(delay * 2, 64000)
      else {
        previous = tasks
        delay = interval
        update(tasks)
      }
    }).catch(() => {
      if (signal.aborted) return
      delay = Math.min(delay * 2, 64000)
      failed()
    }).finally(() => {
      pending = undefined
      schedule()
    })
    return pending
  }
  function pause() {
    paused = true
    clearTimeout(timer)
    controller?.abort()
  }
  return {
    refresh, pause,
    async resume() {
      // Discard any read started before the edit, then request the new baseline.
      await pending
      paused = false
      delay = interval
      await refresh()
    },
    stop() {
      stopped = true
      pause()
    },
  }
}
