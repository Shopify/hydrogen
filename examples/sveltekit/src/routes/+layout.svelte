<script lang="ts">
	import '../app.css';
	import { afterNavigate, goto } from '$app/navigation';
	import { routeTemplates } from '#lib/route-templates.ts';
	import { onMount, tick } from 'svelte';
	import { defaultI18n } from '@shared/config';
	import {
		initializeShopifyScripts,
		renderShopifyScriptTags,
	} from '@shopify/hydrogen';
	import CartDrawer from '#lib/components/CartDrawer.svelte';
	import Header from '#lib/components/Header.svelte';
	import Footer from '#lib/components/Footer.svelte';
	import { AnalyticsEvent, addAnalyticsConsoleDestination, getAnalytics } from '#lib/analytics.ts';
	import { connectCartStore } from '#lib/cart.ts';

	let { children, data } = $props();

	const shopifyScriptTagsHtml = $derived(
		renderShopifyScriptTags({
			...data.shopIdentity,
			i18n: defaultI18n
		}).join('\n')
	);

	// `goto` rejects a URL that matches none of this app's routes. Load that URL as a full page, as
	// Hydrogen does when it gets no `navigate` callback.
	const navigate = (url: string) => goto(url).catch(() => window.location.assign(url));

	onMount(() => {
		connectCartStore();
		initializeShopifyScripts({ navigate, routes: routeTemplates });
		const cleanupAnalyticsConsoleDestination = addAnalyticsConsoleDestination();
		return () => {
			cleanupAnalyticsConsoleDestination?.();
		};
	});

	afterNavigate(async ({ from }) => {
		const analytics = getAnalytics();
		if (analytics) {
			analytics.publish(AnalyticsEvent.PAGE_VIEWED);
		}
		if (!from) return;

		await tick();
		document.getElementById('main-content')?.focus({ preventScroll: true });
	});

</script>

<svelte:head>
	{@html shopifyScriptTagsHtml}
</svelte:head>

<div class="bg-white text-black">
	<a
		href="#main-content"
		class="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-full focus:bg-black focus:px-4 focus:py-2 focus:text-sm focus:font-bold focus:text-white"
	>
		Skip to main content
	</a>
	<Header collections={data.headerCollections} />
	{@render children()}
	<Footer />
	<CartDrawer />
</div>
