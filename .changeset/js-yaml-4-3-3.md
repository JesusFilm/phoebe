---
"phoebe-agent": patch
---

The companion app now ships js-yaml 4.3.3, which limits string length when it converts array keys to strings. This prevents a possible denial of service.
