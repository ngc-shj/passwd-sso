# Coding Deviation Log: stepup-deferred-decisions

No deviation from the locked contracts.

Evidence that the tests can fail (run on a copy of the tree outside the repository, one
change at a time, after a green run of the unchanged copy): removing the step-up call
from each of the seven handlers, the step-up branch from each of the seven clients, the
unmount guard from `useInlineReauth`, and its latest-render lookup each fail at least one
of the tests added for them.
