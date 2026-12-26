<script lang="ts">
	import FullScreenMap from '$lib/FullScreenMap.svelte';

	let { data } = $props();
</script>

<FullScreenMap liveloxEnabled={data.liveloxEnabled} />
