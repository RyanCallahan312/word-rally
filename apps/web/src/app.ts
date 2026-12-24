import type * as Boot from "#room/boot";

const seatKey = "word-rally.room.v1";
const codePattern = /^(?!PING)[A-Z]{4}$/u;
const namePattern = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,15}$/u;
const savedCode = /"code"\s*:\s*"(?<code>[A-Z]{4})"/u;
const savedCredential = /"credential"\s*:\s*"(?<credential>[^"\\]+)"/u;
const { origin, search } = window.location;

// Why: request keyboard resizing in Chromium without sending WebKit an unsupported viewport key.
if ("virtualKeyboard" in navigator) {
  const viewport = document.querySelector<HTMLMetaElement>(
    'meta[name="viewport"]'
  );

  if (viewport) {
    viewport.content += ", interactive-widget=resizes-content";
  }
}

const normalize = (value: string) => value.trim().toUpperCase();

const initialCode = () => {
  const raw = new URLSearchParams(search).get("room");

  if (raw === null || raw === "") {
    return "";
  }

  const next = normalize(raw);

  return codePattern.test(next) ? next : "";
};

const readSeat = () => {
  try {
    const raw = window.sessionStorage.getItem(seatKey);

    if (raw === null || raw === "") {
      return null;
    }

    const code = savedCode.exec(raw)?.groups?.["code"];
    const credential = savedCredential.exec(raw)?.groups?.["credential"];

    if (
      code !== undefined &&
      credential !== undefined &&
      credential !== "" &&
      codePattern.test(code)
    ) {
      return { code, credential };
    }
  } catch {
    // Why: Browsers with restricted storage start fresh without a saved seat.
  }

  return null;
};

let warmedRoom = false;
let warmedHost = false;

const warm = (forHost: boolean) => {
  if (!warmedRoom) {
    warmedRoom = true;
    void import("#room/boot").catch(() => {
      warmedRoom = false;
    });
    void import("#room/link").catch(() => {
      // Why: Speculative preload; room connection retries on demand.
    });
  }

  if (forHost && !warmedHost) {
    warmedHost = true;
    void import("#host/invitation").catch(() => {
      warmedHost = false;
    });
  }
};

const startPreflight = (path: string, body: string | PromiseLike<string>) => {
  let pending: Promise<Response> | undefined = Promise.resolve(body).then(
    (payload): PromiseLike<Response> =>
      window.fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
      })
  );

  return (target: string): Promise<Response> | undefined => {
    if (target !== path || !pending) {
      return undefined;
    }

    const result = pending;
    pending = undefined;

    return result;
  };
};

const showConnecting = () => {
  const main = document.createElement("main");
  main.className = "home";
  const heading = document.createElement("h2");
  heading.textContent = "Connecting…";
  main.append(heading);
  document.body.replaceChildren(main);
};

const onPageHide = (event: PageTransitionEvent) => {
  if (!event.persisted) {
    return;
  }

  window.addEventListener(
    "pageshow",
    () => {
      window.location.reload();
    },
    { once: true }
  );
};

const handoff = (
  forHost: boolean,
  path: string,
  body: string | PromiseLike<string>,
  run: (boot: typeof Boot, preflight: ReturnType<typeof startPreflight>) => void
) => {
  window.removeEventListener("pagehide", onPageHide);
  showConnecting();
  const preflight = startPreflight(path, body);
  warm(forHost);

  void import("#room/boot")
    .then((boot) => {
      run(boot, preflight);

      return boot;
    })
    .catch(() => {
      window.location.reload();
    });
};

const code = initialCode();
const saved = readSeat();

if (saved && (!code || saved.code === code)) {
  handoff(
    false,
    `/api/rooms/${saved.code}/admissions`,
    Response.json(saved.credential)
      .text()
      .then((credential) => `{"_tag":"Resume","credential":${credential}}`),
    (boot, preflight) => {
      boot.bootRestore(origin, code, preflight);
    }
  );
} else {
  window.addEventListener("pagehide", onPageHide, { once: true });

  let roomCode = code;
  let nickname = "";
  let joining = roomCode.length > 0;
  let helpOpen = false;
  let feedbackText = "";
  let busy = false;

  if (joining) {
    warm(false);
  }

  const main = document.querySelector<HTMLElement>("main.home");

  const logoNode =
    main?.querySelector("h1.logo") ??
    (() => {
      const h1 = document.createElement("h1");
      h1.className = "logo";
      const img = document.createElement("img");
      img.src = "/word-rally.svg";
      img.alt = "Word Rally!";
      img.width = 700;
      img.height = 356;
      h1.append(img);

      return h1;
    })();

  const renderHelp = (container: HTMLElement) => {
    const section = document.createElement("section");
    section.className = "card instructions";

    const h2 = document.createElement("h2");
    h2.textContent = "How to play";

    const ol = document.createElement("ol");

    for (const step of [
      "Host on the big screen. Everyone joins on a phone, including the host if they want to play.",
      "Race the clock together. Type or tap letters to make a word that fits an answer slot. Each tile works once per guess.",
      "The first finder scores for everyone. Reach the target in all five levels to win.",
      "Watch for decoys. Two-thirds of the way through, any ? tiles and decoys reveal themselves—and solving a word that needs a ? reveals it early.",
    ]) {
      const li = document.createElement("li");
      li.textContent = step;
      ol.append(li);
    }

    const gotIt = document.createElement("button");
    gotIt.type = "button";
    gotIt.className = "primary";
    gotIt.textContent = "Got it";
    gotIt.addEventListener("click", () => {
      helpOpen = false;
      sync();
    });

    section.append(h2, ol, gotIt);
    container.replaceChildren(logoNode, section);
  };

  const entryCard = main?.querySelector<HTMLElement>("section.card.entry");
  const helpButton = main?.querySelector<HTMLButtonElement>("button.link");

  const bindEntry = (section: HTMLElement, howBtn: HTMLButtonElement) => {
    const hostAction = section.querySelector<HTMLElement>(".host-action");

    const hostBtn =
      hostAction?.querySelector<HTMLButtonElement>("button.primary");

    const form = section.querySelector<HTMLFormElement>("form.join");
    const label = form?.querySelector<HTMLLabelElement>("label");
    const input = form?.querySelector<HTMLInputElement>("input#entry");

    const submitBtn =
      form?.querySelector<HTMLButtonElement>("button.secondary");

    if (!hostAction || !hostBtn || !form || !label || !input || !submitBtn) {
      return () => {
        // Why: Incomplete shell falls back cleanly when DOM is unavailable.
      };
    }

    const roomHeading = document.createElement("h2");
    const warning = document.createElement("p");
    warning.className = "warning";
    warning.setAttribute("role", "alert");

    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "link";
    backBtn.textContent = "Change room";

    hostBtn.addEventListener("pointerenter", () => {
      warm(true);
    });
    hostBtn.addEventListener("focus", () => {
      warm(true);
    });
    hostBtn.addEventListener("click", () => {
      if (busy) {
        return;
      }

      busy = true;
      handoff(true, "/api/rooms", '{"_tag":"Create"}', (boot, preflight) => {
        boot.bootHost(origin, preflight);
      });
    });

    input.addEventListener("focus", () => {
      warm(false);
    });
    input.addEventListener("input", () => {
      feedbackText = "";

      if (joining) {
        nickname = input.value;
      } else {
        roomCode = normalize(input.value);
        input.value = roomCode;
      }

      if (warning.isConnected) {
        warning.remove();
      }
    });

    submitBtn.addEventListener("pointerenter", () => {
      warm(false);
    });
    submitBtn.addEventListener("focus", () => {
      warm(false);
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();

      if (busy) {
        return;
      }

      if (!joining) {
        roomCode = normalize(input.value);

        if (!codePattern.test(roomCode)) {
          feedbackText = "Enter the four letters on the display.";
          syncEntry();

          return;
        }

        joining = true;
        feedbackText = "";
        warm(false);
        syncEntry();
        input.focus();

        return;
      }

      nickname = input.value.trim();

      if (!namePattern.test(nickname)) {
        feedbackText =
          "Use 1–16 letters or numbers. Spaces, _ and - are fine inside.";
        syncEntry();

        return;
      }

      busy = true;
      handoff(
        false,
        `/api/rooms/${roomCode}/admissions`,
        Response.json(nickname)
          .text()
          .then((name) => `{"_tag":"Join","name":${name}}`),
        (boot, preflight) => {
          boot.bootJoin(origin, roomCode, nickname, preflight);
        }
      );
    });

    backBtn.addEventListener("click", () => {
      joining = false;
      roomCode = "";
      feedbackText = "";
      syncEntry();
      input.focus();
    });

    howBtn.addEventListener("click", () => {
      helpOpen = true;
      sync();
    });

    const syncEntry = () => {
      if (joining) {
        roomHeading.textContent = `Room ${roomCode}`;

        if (hostAction.isConnected) {
          hostAction.replaceWith(roomHeading);
        } else if (!roomHeading.isConnected) {
          section.prepend(roomHeading);
        }

        label.textContent = "Your nickname";
        input.maxLength = 16;
        input.placeholder = "Name";
        input.setAttribute("aria-label", "Nickname");
        input.value = nickname;
        submitBtn.textContent = "Join game";

        if (!backBtn.isConnected) {
          section.append(backBtn);
        }
      } else {
        if (roomHeading.isConnected) {
          roomHeading.replaceWith(hostAction);
        } else if (!hostAction.isConnected) {
          section.prepend(hostAction);
        }

        label.textContent = "Room code";
        input.maxLength = 4;
        input.placeholder = "ABCD";
        input.setAttribute("aria-label", "Room code");

        if (input.value && !roomCode) {
          roomCode = normalize(input.value);
        }

        input.value = roomCode;
        submitBtn.textContent = "Join by code";
        backBtn.remove();
      }

      if (feedbackText) {
        warning.textContent = feedbackText;

        if (!warning.isConnected) {
          form.after(warning);
        }
      } else {
        warning.remove();
      }
    };

    return syncEntry;
  };

  const syncEntry =
    main && entryCard && helpButton
      ? bindEntry(entryCard, helpButton)
      : () => {
          // Why: Only run when prerendered Home shell is present.
        };

  const sync = () => {
    if (!main || !entryCard || !helpButton) {
      return;
    }

    if (helpOpen) {
      renderHelp(main);

      return;
    }

    syncEntry();

    if (!entryCard.isConnected) {
      main.replaceChildren(logoNode, entryCard, helpButton);
    }
  };

  if (joining) {
    sync();
  }
}
