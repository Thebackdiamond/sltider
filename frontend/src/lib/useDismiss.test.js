import { act } from "react";
import { createRoot } from "react-dom/client";
import { useDismiss } from "./useDismiss";

global.IS_REACT_ACT_ENVIRONMENT = true;

test("closes when focus or a click moves outside, not inside", () => {
  const close = jest.fn();
  const Box = () => <><div ref={useDismiss(close)}><input id="in" /></div><button id="out">x</button></>;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(<Box />));

  document.getElementById("in").focus();
  expect(close).not.toHaveBeenCalled();
  document.getElementById("out").focus();
  expect(close).toHaveBeenCalledTimes(1);
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  expect(close).toHaveBeenCalledTimes(2);

  act(() => root.unmount());
});
