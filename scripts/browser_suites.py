"""Select tests for one isolated browser project, in a deterministic order."""
import os


# The two slow save/upload scenarios balance the shorter workflows. Keep the
# two calendar scenarios (daily, quick-note) in different disposable accounts.
SUITES = {
    'core': (
        'workspace', 'exchange', 'contents', 'templates', 'outline-ui', 'previews',
        'reading', 'daily', 'realtime', 'knowledge', 'planner', 'reading-extras',
    ),
    'features': (
        'save-safety', 'upload-queue', 'quick-note', 'share-preview', 'editor-actions',
        'editor-lists', 'reading-next', 'form-tools', 'task-planning', 'editor-range',
        'offline-library', 'editor-embeds', 'footnotes', 'mind-map',
    ),
}


def select(group, suites='*'):
    if group not in SUITES:
        raise ValueError('Unknown browser group')
    if suites == '*':
        return SUITES[group]
    names = suites.split()
    known = set().union(*SUITES.values())
    if len(names) != len(set(names)) or not known.issuperset(names):
        raise ValueError('Unknown or repeated browser suite')
    selected = tuple(name for name in SUITES[group] if name in names)
    if not selected:
        raise ValueError(f'No browser tests selected for {group}')
    return selected


if __name__ == '__main__':
    print(*select(os.environ['THINKFLOW_SUITE'], os.environ.get('THINKFLOW_BROWSER_SUITES', '*')))
