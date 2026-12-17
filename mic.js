// Side panels cannot show Chrome's mic permission prompt directly, so request it once in a tab.
navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => {
  s.getTracks().forEach((t) => t.stop());
  document.getElementById("s").textContent = "Microphone allowed. Closing this tab…";
  setTimeout(() => window.close(), 1200);
}).catch((e) => {
  document.getElementById("s").textContent = "Permission denied (" + e.name + "). Click the lock icon in the address bar → Microphone → Allow, then refresh.";
});
