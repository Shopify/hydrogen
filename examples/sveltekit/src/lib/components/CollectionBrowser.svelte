<script lang="ts">
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import type { AvailableFilter, ProductFilter } from '@shopify/hydrogen';
	import { onDestroy, untrack } from 'svelte';
	import { readable } from 'svelte/store';
	import {
		createCollectionController,
		getFilterRemovalUrl,
		getSortByValue,
		isFilterInputActive,
		normalizeCollectionSearch,
		serializeCollectionParams
	} from '@shopify/hydrogen';

	import ProductCard, { type ProductCardData } from './ProductCard.svelte';

	let {
		title,
		description,
		id,
		handle,
		dataSearch,
		products,
		availableFilters
	}: {
		title: string;
		description: string | null;
		id: string;
		handle: string;
		dataSearch: string;
		products: ProductCardData[];
		availableFilters: AvailableFilter[];
	} = $props();

	const SORT_OPTIONS = [
		{ label: 'Featured', value: getSortByValue('COLLECTION_DEFAULT', false) },
		{ label: 'Best selling', value: getSortByValue('BEST_SELLING', false) },
		{ label: 'Alphabetically, A-Z', value: getSortByValue('TITLE', false) },
		{ label: 'Alphabetically, Z-A', value: getSortByValue('TITLE', true) },
		{ label: 'Price, low to high', value: getSortByValue('PRICE', false) },
		{ label: 'Price, high to low', value: getSortByValue('PRICE', true) },
		{ label: 'Date, old to new', value: getSortByValue('CREATED', false) },
		{ label: 'Date, new to old', value: getSortByValue('CREATED', true) }
	];

	const collectionPath = $derived(page.url.pathname);
	// The search string of the last navigation that the controller asked for.
	let browseTarget: string | null = null;

	// The controller sends the collection view event on the first `update()` and for each new
	// handle, and an update event for each filter or sort change.
	const controller = untrack(() =>
		createCollectionController({
			data: { id, handle, productsCount: products.length, dataSearch },
			urlSearch: page.url.search,
			navigate: (search, strategy) => {
				const target = normalizeCollectionSearch(search);
				browseTarget = target;
				void goto(`${collectionPath}${search}`, {
					replace: strategy === 'replace',
					reset: false
				}).finally(() => {
					// A newer change may own the target now.
					if (browseTarget === target) browseTarget = null;
				});
			}
		})
	);
	const browseState = readable(controller.store.getState(), (set) =>
		controller.store.subscribe(set)
	);

	// Runs on the client after mount, and again for each new URL or loader data.
	$effect(() => {
		const input = {
			urlSearch: page.url.search,
			data: { id, handle, productsCount: products.length, dataSearch }
		};
		// Untracked, so the reads in `navigate` don't rerun the effect.
		untrack(() => controller.update(input));
	});
	onDestroy(() => controller.destroy());

	const currentSortValue = $derived(
		$browseState.sortKey ? getSortByValue($browseState.sortKey, $browseState.reverse) : getSortByValue('COLLECTION_DEFAULT', false)
	);
	const hasActiveFilters = $derived($browseState.filters.length > 0);
	const isLoading = $derived($browseState.status === 'loading');
	const currentParams = $derived(serializeCollectionParams($browseState));
	const priceMin = $derived($browseState.filters.find((filter) => filter.price)?.price?.min ?? '');
	const priceMax = $derived($browseState.filters.find((filter) => filter.price)?.price?.max ?? '');
	let priceTimer: ReturnType<typeof setTimeout> | undefined;
	let form = $state<HTMLFormElement>();

	function cancelPriceSubmit() {
		clearTimeout(priceTimer);
		priceTimer = undefined;
	}

	// Discards an unsubmitted price, and shows the price bounds of the store.
	function resetPriceDraft() {
		cancelPriceSubmit();
		const price = controller.store.getState().filters.find((filter) => filter.price)?.price;
		const bounds = [
			['filter.v.price.gte', price?.min],
			['filter.v.price.lte', price?.max]
		] as const;
		for (const [name, value] of bounds) {
			const input = form?.elements.namedItem(name);
			if (input instanceof HTMLInputElement) input.value = String(value ?? '');
		}
	}

	beforeNavigate(({ type, to }) => {
		// The form's own goto can reach this hook after newer typing has started.
		const isBrowseNavigation =
			type === 'goto' &&
			to?.url.pathname === collectionPath &&
			normalizeCollectionSearch(to.url.search) === browseTarget;
		if (!isBrowseNavigation) cancelPriceSubmit();
	});
	onDestroy(cancelPriceSubmit);

	$effect(() => {
		// URL commits for an earlier submission must not cancel newer typing.
		activePriceValue('min');
		activePriceValue('max');
		cancelPriceSubmit();
	});

	function onSubmit(event: SubmitEvent) {
		cancelPriceSubmit();
		event.preventDefault();
		controller.store.handleFormSubmit(event);
	}

	function onSortChange(event: Event) {
		(event.target as HTMLSelectElement).form?.requestSubmit();
	}

	function onFilterChange(event: Event, filter: AvailableFilter) {
		const checkbox = event.target as HTMLInputElement;
		if (isMutuallyExclusive(filter) && checkbox.checked) {
			uncheckSiblings(checkbox);
		}
		checkbox.form?.requestSubmit();
	}

	function activePriceValue(bound: 'min' | 'max') {
		return bound === 'min' ? priceMin : priceMax;
	}

	function onPriceInput(event: Event) {
		cancelPriceSubmit();
		const input = event.target as HTMLInputElement;
		const form = input.form;
		priceTimer = setTimeout(() => {
			priceTimer = undefined;
			form?.requestSubmit();
		}, 350);
	}

	function uncheckSiblings(checkbox: HTMLInputElement) {
		const form = checkbox.form;
		if (!form) return;
		for (const el of form.elements) {
			if (
				el instanceof HTMLInputElement &&
				el !== checkbox &&
				el.name === checkbox.name &&
				el.type === 'checkbox'
			) {
				el.checked = false;
			}
		}
	}

	function isMutuallyExclusive(filter: AvailableFilter): boolean {
		return (
			filter.type === 'BOOLEAN' ||
			filter.values.some((value) => {
				const entries = filterInputToParamEntries(value.input);
				return entries.length === 1 && entries[0].name === 'filter.v.availability';
			})
		);
	}

	function filterInputToParamEntries(input: string): Array<{ name: string; value: string }> {
		let filter: ProductFilter;
		try {
			filter = JSON.parse(input) as ProductFilter;
		} catch {
			return [];
		}
		return Array.from(
			serializeCollectionParams({ filters: [filter], sortKey: undefined, reverse: false }),
			([name, value]) => ({ name, value })
		);
	}

	function describeFilter(filter: ProductFilter): string {
		if (filter.tag) return filter.tag;
		if (filter.productType) return filter.productType;
		if (filter.productVendor) return filter.productVendor;
		if (filter.available != null) return filter.available ? 'In stock' : 'Out of stock';
		if (filter.variantOption) return `${filter.variantOption.name}: ${filter.variantOption.value}`;
		if (filter.price) {
			const { min, max } = filter.price;
			if (min != null && max == null) return `$${min}+`;
			if (max != null && min == null) return `Up to $${max}`;
			if (min != null && max != null) return `$${min} - $${max}`;
		}
		return 'Filter';
	}

	// A plain left click runs the store action. Other clicks, and no JavaScript, follow the link.
	function isPlainClick(event: MouseEvent): boolean {
		return (
			event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
		);
	}

	function removeFilter(event: MouseEvent, filter: ProductFilter) {
		if (!isPlainClick(event)) return;
		event.preventDefault();
		controller.store.toggleFilter(filter, { history: 'push' });
		resetPriceDraft();
	}

	function clearAll(event: MouseEvent) {
		if (!isPlainClick(event)) return;
		event.preventDefault();
		controller.store.reset({ history: 'push' });
		resetPriceDraft();
	}

	function filterRemovalHref(filter: ProductFilter): string {
		const removal = getFilterRemovalUrl(currentParams, filter);
		return removal === '?' ? collectionPath : `${collectionPath}${removal}`;
	}

	function visibleValues(filter: AvailableFilter) {
		return filter.values.filter((value) => value.count > 0);
	}

	function visibleFilters(filters: AvailableFilter[]) {
		return filters.filter(
			(filter) => filter.type === 'PRICE_RANGE' || visibleValues(filter).length > 0
		);
	}
</script>

<main class="mx-auto max-w-[1480px] px-6 py-16 md:py-20">
	<header class="max-w-2xl">
		<h1 class="text-6xl font-black tracking-tight md:text-8xl">{title}</h1>
		{#if description}
			<p class="mt-6 text-base leading-relaxed text-black/70 md:text-lg">{description}</p>
		{/if}
		<p class="mt-3 text-sm text-black/50">
			{products.length} {products.length === 1 ? 'product' : 'products'}
		</p>
	</header>

	<div class="mt-12">
		<form
			bind:this={form}
			onsubmit={onSubmit}
			method="get"
			action={collectionPath}
			class="flex gap-12"
		>
			{#if availableFilters.length > 0}
				<!-- Key on the handle, so an unsubmitted price or checkbox from the last collection does not stay in the form. -->
				{#key handle}
					<aside class="hidden w-60 shrink-0 md:block">
						<h2 class="text-sm font-semibold tracking-wider text-black/50 uppercase">Filters</h2>
						<div class="mt-6 space-y-8">
							{#each visibleFilters(availableFilters) as filter (filter.id)}
								<fieldset
									aria-busy={isLoading}
									class={isLoading ? 'opacity-60' : undefined}
								>
									<legend class="text-sm font-semibold">{filter.label}</legend>
									{#if filter.type === 'PRICE_RANGE'}
										<div class="mt-3 flex items-center gap-2">
											<input
												type="number"
												name="filter.v.price.gte"
												min="0"
												step="any"
												placeholder="Min"
												aria-label="Minimum price"
												value={activePriceValue('min')}
												class="min-w-0 rounded border border-black/15 px-3 py-1.5 text-sm"
												oninput={onPriceInput}
											/>
											<span class="text-sm text-black/40">to</span>
											<input
												type="number"
												name="filter.v.price.lte"
												min="0"
												step="any"
												placeholder="Max"
												aria-label="Maximum price"
												value={activePriceValue('max')}
												class="min-w-0 rounded border border-black/15 px-3 py-1.5 text-sm"
												oninput={onPriceInput}
											/>
										</div>
									{:else if visibleValues(filter).length > 0}
										<div class="mt-3 space-y-2">
											{#each visibleValues(filter) as value (value.id)}
												{@const entry = filterInputToParamEntries(value.input)[0]}
												{#if entry}
													<label class="flex cursor-pointer items-center gap-2 text-sm">
														<input
															type="checkbox"
															name={entry.name}
															value={entry.value}
															checked={isFilterInputActive($browseState.filters, value.input)}
															class="h-4 w-4 rounded border-black/20"
															onchange={(event) => onFilterChange(event, filter)}
														/>
														<span class={isFilterInputActive($browseState.filters, value.input) ? 'font-medium' : ''}>
															{value.label}
														</span>
														<span class="ml-auto text-xs text-black/40">({value.count})</span>
													</label>
												{/if}
											{/each}
										</div>
									{/if}
								</fieldset>
							{/each}
						</div>
						<noscript>
							<button
								type="submit"
								class="mt-8 w-full rounded bg-black px-4 py-2 text-sm font-semibold text-white hover:bg-black/80"
							>
								Apply
							</button>
						</noscript>
					</aside>
				{/key}
			{/if}

			<div class="flex-1">
				<div class="flex items-center justify-between border-b border-black/10 pb-4">
					<div class="flex items-center gap-4">
						{#if hasActiveFilters}
							<a
								href={collectionPath}
								class="text-sm text-black/60 underline hover:text-black"
								onclick={clearAll}
							>
								Clear all
							</a>
						{/if}
						<span role="status" aria-live="polite" aria-atomic="true" class="text-sm text-black/40">
							{isLoading ? 'Updating...' : ''}
						</span>
					</div>

					<label class="flex items-center gap-2 text-sm">
						<span class="text-black/60">Sort by</span>
						<select
							name="sort_by"
							value={currentSortValue}
							aria-busy={isLoading}
							class="rounded border border-black/15 bg-white px-3 py-1.5 text-sm font-medium"
							class:opacity-50={isLoading}
							onchange={onSortChange}
						>
							{#each SORT_OPTIONS as option (option.value)}
								<option value={option.value}>{option.label}</option>
							{/each}
						</select>
					</label>
				</div>

				{#if hasActiveFilters}
					<div class="mt-4 flex flex-wrap gap-2">
						{#each $browseState.filters as filter (JSON.stringify(filter))}
							<a
								href={filterRemovalHref(filter)}
								onclick={(event) => removeFilter(event, filter)}
								class="inline-flex items-center gap-1.5 rounded-full bg-black/5 px-3 py-1 text-sm hover:bg-black/10"
							>
								{describeFilter(filter)}
								<span aria-hidden="true">x</span>
							</a>
						{/each}
					</div>
				{/if}

				<section
					class={isLoading
						? 'mt-8 grid grid-cols-2 gap-x-6 gap-y-12 opacity-50 transition-opacity duration-200 md:grid-cols-3'
						: 'mt-8 grid grid-cols-2 gap-x-6 gap-y-12 opacity-100 transition-opacity duration-200 md:grid-cols-3'}
				>
					{#each products as product (product.handle)}
						<ProductCard {product} context="collection" />
					{/each}
				</section>

				{#if products.length === 0 && !isLoading}
					<div class="mt-16 text-center">
						<p class="text-lg text-black/60">No products found matching your filters.</p>
						{#if hasActiveFilters}
							<a
								href={collectionPath}
								class="mt-4 inline-block text-sm font-semibold underline"
								onclick={clearAll}
							>
								Clear all filters
							</a>
						{/if}
					</div>
				{/if}
			</div>
		</form>
	</div>
</main>
