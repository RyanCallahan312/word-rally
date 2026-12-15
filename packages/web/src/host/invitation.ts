import { Result, Schema } from "effect";
import { Url } from "effect/http";
import { Html } from "effect/ui/html";
import qr from "qrcode-generator";

const qrImage = (url: URL) =>
  Result.try(() => {
    const matrix = qr(0, "M");
    matrix.addData(url.href);
    matrix.make();

    return { src: matrix.createDataURL(7, 28), host: url.host };
  });

const InvitationProps = Schema.Struct({
  origin: Schema.String,
  code: Schema.String,
});

export const Invitation = Html.component({
  name: "Invitation",
  props: InvitationProps,
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => {
    const { origin, code } = h.props;

    return h.div.class("card invitation").children(
      Url.fromString(origin).pipe(
        Result.map(Url.setUrlParams({ room: code })),
        Result.flatMap(qrImage),
        Result.match({
          onSuccess: ({ src, host }) => [
            h.h2("Scan to join"),
            h.img.attrs({ src, alt: `Join room ${code}` }),
            h.p("Or enter this code at ", h.b(host)),
          ],
          onFailure: () => [
            h.h2("Join by code"),
            h.p("Enter this code at ", h.b(origin)),
          ],
        })
      ),
      h.strong.class("code").children(code)
    );
  },
});
