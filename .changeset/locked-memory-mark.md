---
"phoebe-agent": patch
---

A unit in a tenant's own container can no longer get the tenant's other units killed by removing its memory mark. This applies only to a tenant that sets `container`, which is not ready for general use yet.

When memory runs out, the kernel kills the commands that units run before it kills the runner, because Phoebe marks those commands. A command could remove its mark and then use up the memory, and the kernel killed the other units first and sometimes restarted the container. The mark is now locked, and a command has it as soon as it starts.

The container gets one more privilege for this, `SYS_RESOURCE`. Units do not have it. Run `phoebe start` after you upgrade, which replaces the tenants' containers. Until then a unit can still remove its mark.
