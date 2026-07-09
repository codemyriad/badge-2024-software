// port-help.js — shared "couldn't open the serial port" help, used by both the
// flash dialog and the on-badge editing dialog. When a device shows up in the
// chooser but open() fails, on Linux it's almost always a permission/ownership
// problem, not a wedged badge — the generic "unplug/replug" advice actively
// misdirects. These render the real fix.

export const isLinuxHost = () =>
  /linux/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "");

// Copy-pasteable Linux fix: grant the user access to the Tildagon's USB device
// (16d0:120e — the badge's USB descriptor, not the hexpansion vid/pid). The
// udev rule applies immediately and survives replug; the dialout group is the
// simpler alternative but needs a re-login.
export const linuxPortFix = () => `
  <p>On Linux, give your user access to the badge. The robust fix (works right
  away, survives replug) is a udev rule — put this one line in
  <code>/etc/udev/rules.d/50-tildagon.rules</code>:</p>
  <pre class="flash-log">SUBSYSTEM=="tty", ATTRS{idVendor}=="16d0", ATTRS{idProduct}=="120e", TAG+="uaccess", MODE="0666"</pre>
  <p>then reload it (no replug needed):</p>
  <pre class="flash-log">sudo udevadm control --reload-rules &amp;&amp; sudo udevadm trigger</pre>
  <p class="dim flash-note">Simpler alternative, but you must log out and back in
  afterwards: <code>sudo usermod -aG dialout $USER</code>.</p>`;

// The shared "the device opened in the chooser but the browser couldn't open
// its serial port" explanation, plus the Linux fix when relevant. `esc` is the
// caller's HTML-escaper (both dialogs already have one).
export const portOpenHelp = (error, esc) => `
  <p class="flash-err">${esc(error)}</p>
  <p>The badge is plugged in and showed up in the chooser, but the browser
  couldn't <em>open</em> its serial port. That's a permission or ownership
  problem, not a wedged badge — usually one of:</p>
  <ul class="flash-note">
    <li><strong>Another program is holding the port</strong> — a REPL,
    <code>mpremote</code>, <code>screen</code>/<code>picocom</code>, or another
    browser tab. Close it and hit try again.</li>
    <li><strong>Your user can't access the serial device</strong> (the common
    one on Linux).</li>
  </ul>
  ${isLinuxHost() ? linuxPortFix() : ""}`;
