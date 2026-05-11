# Vendored third-party libraries

These files are bundled with the extension because Chrome MV3's default
content-security-policy (`script-src 'self'`) blocks loading scripts from
a CDN at runtime. Update by re-downloading the same version from the
official URL — keep this README in sync with the version + source.

## chart.umd.min.js

* Source: https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js
* License: MIT (https://github.com/chartjs/Chart.js/blob/master/LICENSE.md)
* Used by: `extension/options/options.html` for the dashboard pie + bar charts.
