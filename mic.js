// Side panel gak bisa nampilin prompt izin mikrofon, jadi izinnya diminta sekali di tab ini.
navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => {
  s.getTracks().forEach((t) => t.stop());
  document.getElementById("s").textContent = "Sip, mikrofon udah diizinin. Tab ini nutup sendiri…";
  setTimeout(() => window.close(), 1200);
}).catch((e) => {
  document.getElementById("s").textContent = "Izin ditolak (" + e.name + "). Buka ikon gembok di address bar → Mikrofon → Izinkan, terus refresh.";
});
