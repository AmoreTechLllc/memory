<script setup lang="ts">
import { useRouter } from 'vue-router'

const router = useRouter()

const tags = [
  { name: '#figma-design', amount: '1.4M posts', bg: 'linear-gradient(135deg, #56c2f3, #3884f6)', rotate: '-4deg', top: '15px', left: '4%', width: '28%' },
  { name: '#trending', amount: '2.5M posts', bg: 'linear-gradient(135deg, #f6b36e, #f38a3c)', rotate: '6deg', top: '15px', right: '4%', width: '28%' },
  { name: '#memory', amount: '890k posts', bg: 'linear-gradient(135deg, #f77062, #fe5196)', rotate: '-2deg', top: '75px', left: '36%', width: '28%', zIndex: '10' },
  { name: '#activitypub', amount: '128k posts', bg: 'linear-gradient(135deg, #9b51e0, #7300e6)', rotate: '3deg', bottom: '15px', left: '6%', width: '28%' },
  { name: '#federated', amount: '450k posts', bg: 'linear-gradient(135deg, #22c55e, #16a34a)', rotate: '-5deg', bottom: '15px', right: '6%', width: '28%' }
]
</script>

<template>
  <div class="bg-white rounded-[24px] p-4 shadow-sm overflow-hidden h-[220px] sm:h-[240px] relative w-full select-none">
    <div
      v-for="tag in tags"
      :key="tag.name"
      class="absolute rounded-[16px] p-2.5 sm:p-3 text-white flex flex-col justify-end shadow-md transition-transform hover:scale-105 cursor-pointer"
      :style="{
        background: tag.bg,
        transform: `rotate(${tag.rotate || '0deg'})`,
        top: tag.top,
        left: tag.left,
        right: tag.right,
        bottom: tag.bottom,
        width: tag.width,
        height: '80px',
        zIndex: tag.zIndex || '1'
      }"
      @click="router.push(`/explore?q=${encodeURIComponent(tag.name)}`)"
    >
      <div class="text-[16px] sm:text-[20px] font-bold leading-none mb-0.5 sm:mb-1 text-white/50">#</div>
      <div class="text-[10px] sm:text-xs font-black truncate leading-tight">{{ tag.name.replace('#', '') }}</div>
      <div class="text-[8px] sm:text-[9px] opacity-80 mt-0.5 leading-none">{{ tag.amount }}</div>
    </div>
  </div>
</template>
