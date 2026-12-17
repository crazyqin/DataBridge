<template>
  <!-- A database and an API joined through the DataBridge mark, in the logo's blue. -->
  <svg class="tour-illustration" viewBox="0 0 560 180" role="img" aria-label="数据库经过数桥连接到接口">
    <defs>
      <linearGradient id="tour-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#eaf1ff" /><stop offset="1" stop-color="#f6f9ff" /></linearGradient>
      <linearGradient id="tour-mark" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3f78ee" /><stop offset="1" stop-color="#2556cf" /></linearGradient>
      <pattern id="tour-dots" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#c9d7f2" /></pattern>
      <filter id="tour-shadow" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#2c4a8c" flood-opacity=".14" /></filter>
    </defs>
    <rect width="560" height="180" fill="url(#tour-sky)" />
    <rect x="24" y="12" width="512" height="156" fill="url(#tour-dots)" opacity=".7" />
    <path d="M0 120C90 80 160 150 260 100S420 60 560 112" fill="none" stroke="#d3e0f8" stroke-width="1.2" />
    <path d="M0 70C110 110 190 40 300 80S470 130 560 60" fill="none" stroke="#dfe8fa" stroke-width="1.2" />
    <circle cx="280" cy="90" r="74" fill="none" stroke="#dbe6fb" />
    <circle cx="280" cy="90" r="56" fill="#e3ecfd" />
    <path d="M152 90H224M336 90H408" stroke="#7da2ef" stroke-width="2" stroke-dasharray="4 5" />
    <circle cx="190" cy="90" r="5" fill="#5a86ea" /><circle cx="370" cy="90" r="5" fill="#5a86ea" />
    <g filter="url(#tour-shadow)">
      <rect x="96" y="62" width="56" height="56" rx="14" fill="#fff" />
      <rect x="408" y="62" width="56" height="56" rx="14" fill="#fff" />
      <rect x="236" y="46" width="88" height="88" rx="22" fill="url(#tour-mark)" />
    </g>
    <g fill="none" stroke="#3a6fe6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M136 79c0 3-3.6 4.5-8 4.5S120 82 120 79s3.6-4.5 8-4.5 8 1.5 8 4.5Zm-16 0v22c0 3 3.6 4.5 8 4.5s8-1.5 8-4.5V79m-16 11c0 3 3.6 4.5 8 4.5s8-1.5 8-4.5" />
      <path d="m430 82-8 8 8 8m12-16 8 8-8 8m-4-20-5 24" />
    </g>
    <g fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
      <path d="M256 108h48M260 108V84m40 24V84M258 90c10-16 34-16 44 0M270 108V82m10 26V78m10 30V82" />
    </g>
    <path d="M360 30l3 9 9 3-9 3-3 9-3-9-9-3 9-3Z" fill="#5a86ea" />
    <path d="M206 122l2 6 6 2-6 2-2 6-2-6-6-2 6-2Z" fill="#7da2ef" />
  </svg>
</template>

<style scoped>
.tour-illustration { display: block; width: 100%; height: auto; }
</style>
