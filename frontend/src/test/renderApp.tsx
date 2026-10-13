import { useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { App } from "../App";
import type { View } from "../models";
let entry = 0;

export function TestApp({ initialView = "overview" }: { initialView?: View }) {
  const [router] = useState(() =>
    createMemoryRouter([{ path: "*", element: <App /> }], {
      initialEntries: [
        {
          pathname:
            initialView === "history" ? "/update-history" : "/" + initialView,
          key: `test-${++entry}`,
        },
      ],
    }),
  );
  return <RouterProvider router={router} />;
}
