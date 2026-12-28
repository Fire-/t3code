// The parts of the ui step that can run without a browser: where a thread's page is, and
// whether its timeline shows one of the thread's messages.

// The router decodes each segment once, so an id that itself contains %3A must be encoded.
export const threadUrl = (base, envId, threadId) =>
  `${base}/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`;

// The timeline opens at the bottom and renders only the rows near the viewport, so after a
// long reply the user's message is not in the page. Any message of the thread will do.
export const showsMessage = (rows, ids, viewportHeight) =>
  rows.some(
    (r) => ids.includes(r.id) && r.text.trim() !== "" && r.bottom > 0 && r.top < viewportHeight,
  );

// Playwright runs this in the page, where only the source of showsMessage can go.
export const showsMessageInPage = (ids) => `(${showsMessage})(
  Array.from(document.querySelectorAll("[data-message-role]"), (el) => {
    const { top, bottom } = el.getBoundingClientRect();
    return { id: el.dataset.messageId, text: el.innerText, top, bottom };
  }),
  ${JSON.stringify(ids)},
  innerHeight,
)`;
