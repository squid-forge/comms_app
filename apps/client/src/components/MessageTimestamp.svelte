<script lang="ts">
  const { value, separate }: { value: string; separate: boolean } = $props();

  const date = $derived(new Date(value));
</script>

{#if Number.isFinite(date.getTime())}
  {#if separate}{" · "}{/if}<time
    datetime={date.toISOString()}
    title={date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
  >
    {date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
  </time>
{/if}
