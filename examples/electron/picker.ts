export async function mountPicker(name: string, onSelect: (files: File[]) => void) {
  const target = document.querySelector('image-picker')!;
  const select = (event: Event) => {
    const input = event.target as HTMLInputElement;
    onSelect(Array.from(input.files ?? []));
    input.value = '';
  };
  const props = { type: 'file', multiple: true, accept: 'image/*', 'aria-label': 'Choose photos' };
  if (name === 'react') {
    const { createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    createRoot(target).render(createElement('input', { ...props, onChange: e => select(e.nativeEvent) }));
  } else if (name === 'vue') {
    const { createApp, h } = await import('vue');
    createApp({ render: () => h('input', { ...props, onChange: select }) }).mount(target);
  } else {
    const input = document.createElement('input');
    input.type = props.type;
    input.multiple = true;
    input.accept = props.accept;
    input.setAttribute('aria-label', props['aria-label']);
    if (name === 'angular') {
      const { signal } = await import('@angular/core');
      const selected = signal<File[]>([]);
      input.onchange = () => {
        selected.set(Array.from(input.files ?? []));
        onSelect(selected());
        input.value = '';
      };
    } else input.onchange = select;
    target.append(input);
  }
  target.addEventListener('dragover', e => e.preventDefault());
  target.addEventListener('drop', e => {
    e.preventDefault();
    onSelect(Array.from((e as DragEvent).dataTransfer?.files ?? []));
  });
}
