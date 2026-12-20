/*
 * Horizontal swipe gesture for paging through images.
 *
 * The finger drags the image sideways; letting go past a threshold slides it
 * out and the next one in. Vertical movement is left to the browser (the
 * surface uses `touch-action: pan-y`), so the page still scrolls normally.
 * Works with touch, pen and mouse through Pointer Events.
 *
 * Usage:
 *   attachSwipe(surface, image, {
 *     canSwipe: () => true,           // false to ignore gestures (e.g. while busy)
 *     hasPage:  step => true,         // is there an image at step +1 (next) / -1 (previous)?
 *     turnPage: step => {},           // show that image (called mid-animation)
 *   });
 * Swiping left is step +1 (the next image) and swiping right is step -1 (the previous one),
 * as in a photo gallery.
 */

'use strict';

/** Pixels of movement before deciding whether a gesture is a sideways swipe or a scroll. */
const SWIPE_DECIDE_PX = 10;
/** A release past this share of the image's width turns the page... */
const SWIPE_TURN_FRACTION = 0.2;
/** ...or this many pixels, whichever is smaller (small screens). */
const SWIPE_TURN_MAX_PX = 80;
/** A quick flick turns the page even when it's short (pixels per millisecond). */
const SWIPE_FLICK_SPEED = 0.5;
/** Length of the slide-out and slide-in animations. */
const SWIPE_ANIMATION_MS = 160;

function attachSwipe(surface, image, { canSwipe, hasPage, turnPage }) {
  let gesture = null; // { pointerId, startX, startY, startTime, dx, horizontal }
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  /** Moves the image without animation (follows the finger). */
  function placeImage(dx) {
    image.style.transition = 'none';
    image.style.transform = dx ? `translateX(${dx}px)` : '';
  }

  /** Animates the image to `dx` pixels with the given opacity. */
  function animateImage(dx, opacity = 1) {
    image.style.transition = `transform ${SWIPE_ANIMATION_MS}ms ease-out, opacity ${SWIPE_ANIMATION_MS}ms ease-out`;
    image.style.transform = dx ? `translateX(${dx}px)` : '';
    image.style.opacity = String(opacity);
  }

  /** Slides the current image out, swaps in the next one, and slides that in. */
  function slideToPage(step) {
    if (reducedMotion.matches) {
      placeImage(0);
      turnPage(step);
      return;
    }
    const width = surface.clientWidth;
    animateImage(-step * width, 0);
    setTimeout(() => {
      turnPage(step);
      // Start the new image a little to the side it comes from, then settle it in place.
      placeImage(step * width * 0.3);
      image.style.opacity = '0';
      requestAnimationFrame(() => requestAnimationFrame(() => animateImage(0, 1)));
    }, SWIPE_ANIMATION_MS);
  }

  surface.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button > 0 || !canSwipe()) return;
    gesture = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      dx: 0,
      horizontal: null, // decided after the first few pixels of movement
    };
  });

  surface.addEventListener('pointermove', event => {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (gesture.horizontal === null) {
      if (Math.abs(dx) < SWIPE_DECIDE_PX && Math.abs(dy) < SWIPE_DECIDE_PX) return;
      gesture.horizontal = Math.abs(dx) > Math.abs(dy);
      if (!gesture.horizontal) { gesture = null; return; } // a scroll: leave it to the browser
      surface.setPointerCapture?.(event.pointerId); // keep getting moves (mouse) outside the image
    }
    gesture.dx = dx;
    // At either end there's nothing to show, so the image only gives a little.
    const step = dx < 0 ? 1 : -1;
    placeImage(hasPage(step) ? dx : dx / 4);
  });

  function finishGesture(event, cancelled) {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const { dx, horizontal, startTime } = gesture;
    gesture = null;
    if (!horizontal) return;

    const step = dx < 0 ? 1 : -1;
    const distance = Math.abs(dx);
    const speed = distance / Math.max(1, performance.now() - startTime);
    const farEnough = distance >= Math.min(SWIPE_TURN_MAX_PX, surface.clientWidth * SWIPE_TURN_FRACTION);
    const flicked = speed >= SWIPE_FLICK_SPEED && distance >= SWIPE_DECIDE_PX * 2;
    if (!cancelled && (farEnough || flicked) && hasPage(step)) slideToPage(step);
    else animateImage(0, 1); // not far enough, or nothing there: spring back
  }

  surface.addEventListener('pointerup', event => finishGesture(event, false));
  surface.addEventListener('pointercancel', event => finishGesture(event, true));
}
