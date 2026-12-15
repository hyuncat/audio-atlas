export function initPortraitReveal(portrait: HTMLElement) {
  const control = portrait.querySelector<HTMLInputElement>('.portrait-control')!;
  const photo = portrait.querySelector<HTMLImageElement>('.photo')!;
  const canvas = portrait.querySelector('canvas')!;
  const context = canvas.getContext('2d');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const {width, height} = canvas;

  // One mask pixel per character keeps the developing edge aligned with the type.
  const mask = document.createElement('canvas');
  mask.width = Number(canvas.dataset.columns);
  mask.height = Number(canvas.dataset.rows);
  const maskContext = mask.getContext('2d');
  const pixels = new ImageData(mask.width, mask.height);
  const softEdge = width * .085;
  const cells = Array.from({length: mask.width * mask.height}, (_, index) => ({
    x: (index % mask.width + .5) * width / mask.width,
    y: (Math.floor(index / mask.width) + .5) * height / mask.height,
    grain: (Math.random() - .5) * softEdge * .65,
  }));

  let pointer = {x: width / 2, y: height / 2};
  let center = {...pointer};
  let started = 0;
  let previousFrame = 0;
  let frame = 0;
  let switchedOnEntry = false;

  function locate(event: PointerEvent) {
    const rect = canvas.getBoundingClientRect();
    pointer = {
      x: (event.clientX - rect.left) * width / rect.width,
      y: (event.clientY - rect.top) * height / rect.height,
    };
  }

  function finish() {
    cancelAnimationFrame(frame);
    frame = 0;
    portrait.removeAttribute('data-developing');
  }

  function draw(now: number) {
    const showPhoto = control.checked;
    const progress = Math.max(0, (now - started) / (showPhoto ? 1950 : 2250));
    if (progress >= 1 || reducedMotion.matches || !context || !maskContext) {
      finish();
      return;
    }

    const follow = 1 - Math.exp(-Math.max(0, now - previousFrame) / 75);
    center.x += (pointer.x - center.x) * follow;
    center.y += (pointer.y - center.y) * follow;
    previousFrame = now;
    const farCorner = Math.hypot(Math.max(center.x, width - center.x), Math.max(center.y, height - center.y));
    const bubble = Math.min(width, height) * .15;
    const radius = bubble * Math.min(1, progress * 10)
      + (farCorner + softEdge * 1.5 - bubble) * progress ** 1.45;

    // Retain developed cells when the pointer moves or the direction reverses.
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const distance = Math.hypot(cell.x - center.x, cell.y - center.y);
      const coverage = Math.max(0, Math.min(1, (radius - distance + cell.grain) / softEdge));
      const amount = 255 * coverage * coverage * (3 - 2 * coverage);
      const alpha = i * 4 + 3;
      pixels.data[alpha] = showPhoto
        ? Math.max(pixels.data[alpha], amount)
        : Math.min(pixels.data[alpha], 255 - amount);
    }
    maskContext.putImageData(pixels, 0, 0);
    context.globalCompositeOperation = 'copy';
    context.drawImage(photo, 0, 0, width, height);
    context.globalCompositeOperation = 'destination-in';
    context.imageSmoothingEnabled = false;
    context.drawImage(mask, 0, 0, width, height);
    frame = requestAnimationFrame(draw);
  }

  function start() {
    if (reducedMotion.matches || !context || !maskContext || !photo.complete || !photo.naturalWidth) {
      finish();
      return;
    }
    if (!frame) pixels.data.fill(control.checked ? 0 : 255);
    cancelAnimationFrame(frame);
    center = {...pointer};
    started = previousFrame = performance.now();
    portrait.setAttribute('data-developing', '');
    draw(started);
  }

  control.addEventListener('pointerenter', event => {
    locate(event);
    switchedOnEntry = event.pointerType === 'mouse' || (event.pointerType === 'pen' && event.buttons === 0);
    if (switchedOnEntry) {
      control.checked = !control.checked;
      start();
    }
  });
  control.addEventListener('pointermove', event => { if (frame) locate(event); });
  control.addEventListener('pointerdown', locate);
  control.addEventListener('pointerleave', () => { switchedOnEntry = false; });
  control.addEventListener('click', event => {
    if (switchedOnEntry && event.detail > 0) event.preventDefault();
    if (event.detail === 0) pointer = {x: width / 2, y: height / 2};
  });
  control.addEventListener('change', start);
}
