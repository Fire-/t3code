import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { GuestLinksSignInGate, useGuestLinksAddressField } from "./LabsSettingsPanel";

// The settings row around the field locks its control until a writable environment connects;
// this renders the field's own parts, as the row does once it can write.
function GuestLinksAddressField(props: Parameters<typeof useGuestLinksAddressField>[0]) {
  const field = useGuestLinksAddressField(props);
  return (
    <div>
      {field.control}
      {field.status}
    </div>
  );
}

const addressInput = (container: HTMLElement) => {
  const found = container.querySelector<HTMLInputElement>('[aria-label="Public link address"]');
  expect(found).not.toBeNull();
  return found!;
};
const signInButton = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].find((element) => element.textContent === "Sign in");

async function typeAddress(container: HTMLElement, value: string) {
  await userEvent.fill(addressInput(container), value);
  await act(async () => addressInput(container).blur());
}

const gated = (props: {
  readonly isSignedIn: boolean | undefined;
  readonly publicBaseUrl: string | null;
  readonly onSignIn?: () => void;
}) => (
  <GuestLinksSignInGate onSignIn={() => {}} {...props}>
    <GuestLinksAddressField committed={props.publicBaseUrl} mixed={false} onCommit={() => {}} />
  </GuestLinksSignInGate>
);

it("shows the sign-in wall only while signed out with no public link address", async () => {
  const onSignIn = vi.fn();
  await using wall = await render(gated({ isSignedIn: false, publicBaseUrl: null, onSignIn }), {
    router: false,
  });
  expect(wall.container.querySelector('[aria-label="Public link address"]')).toBeNull();
  await userEvent.click(signInButton(wall.container)!);
  expect(onSignIn).toHaveBeenCalledOnce();

  await wall.rerender(gated({ isSignedIn: false, publicBaseUrl: "https://t3.example.com" }));
  expect(signInButton(wall.container)).toBeUndefined();
  expect(addressInput(wall.container).value).toBe("https://t3.example.com");

  // Clerk has not loaded yet, or the user is signed in: the row shows, never the wall.
  for (const isSignedIn of [undefined, true]) {
    await wall.rerender(gated({ isSignedIn, publicBaseUrl: null }));
    expect(signInButton(wall.container)).toBeUndefined();
    expect(addressInput(wall.container).value).toBe("");
  }
});

it("saves a public link address only when it is an HTTPS origin", async () => {
  const onCommit = vi.fn();
  await using screen = await render(
    <GuestLinksAddressField committed={null} mixed={false} onCommit={onCommit} />,
    { router: false },
  );
  await typeAddress(screen.container, "http://t3.example.com");
  expect(screen.container.querySelector('[role="alert"]')).not.toBeNull();
  expect(onCommit).not.toHaveBeenCalled();

  await typeAddress(screen.container, "https://t3.example.com/");
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
  expect(onCommit).toHaveBeenLastCalledWith("https://t3.example.com");

  // The server echoes the saved address back, as the settings round trip does.
  await screen.rerender(
    <GuestLinksAddressField committed="https://t3.example.com" mixed={false} onCommit={onCommit} />,
  );
  await typeAddress(screen.container, "");
  expect(onCommit).toHaveBeenLastCalledWith(null);
});
