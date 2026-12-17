import { Icon, Star } from '../Icons'
export const metadata = { title: 'Manifesto' }
export default function Manifesto() {
  return (
    <main id="main" className="container inner manifesto">
      <p className="eyebrow">
        <Star />
        Manifesto
      </p>
      <h1>
        The slop flood is coming.
        <br />
        <em>Did you build your ark?</em>
      </h1>
      <article>
        <p className="lead">
          Think of a voice you would know anywhere. Now imagine a machine that can say anything in that voice. How do
          you know who is speaking?
        </p>
        <p>
          We made a strange bargain. We gave a handful of companies our stories, our friendships and the keys to the
          rooms where we meet. They can lock the doors. They can make a person disappear from a conversation without
          anyone hearing the door close.
        </p>
        <h2>Art will be subversive again.</h2>
        <p>
          When the means to make a movie fit in a pocket, who gets to tell the story of a strike? The people on the
          line. Who gets to imagine what comes after it? Anyone who was there. Anyone who shows up tomorrow.
        </p>
        <p>
          Art will be free when we can make it, keep it and pass it on, on our own terms. That includes the freedom to
          keep a work private. A copy of someone’s voice gives you no right to speak for them.
        </p>
        <h2>All is one.</h2>
        <p>
          The first Scape was a Roman bathhouse on a television. Peyton and Dragos made the music as they imagined the
          room. The sound changed the room. The room changed what they played.
        </p>
        <p>
          Now imagine someone walking in. They remember a song. They hum it. By the time they leave, everyone in the
          room has made something together. Try drawing a line between the artist and the audience.
        </p>
        <p>
          We are merging our voices with machines. What language could we share that would let anyone make art? You
          remember the rhythm of a train. You tap it on a table. The machine turns it into a skyline. Someone opens a
          window in that skyline and plays your rhythm back to you.
        </p>
        <p>
          That is the kind of language we want. No one has to learn to code to speak it. No one gets to decide what
          everyone else can say in it. You keep your work and choose who can change it.
        </p>
        <p>
          Art is subversive because anyone can imagine a different world and invite people into it. To survive the
          singularity, we need billions of people doing just that.
        </p>
        <p className="lead">Artist and audience become one. The value is the experience itself.</p>
        <h2>An endless sea of conversations.</h2>
        <p>
          Give people an AI they choose, tools they can take apart and a way to recognize one another. A child can build
          a world for a grandparent. A stranger can answer a song with a city. A community can carry its stories out of
          a walled garden.
        </p>
        <p>
          We want a more human internet. One where you can ask who made something, hear the idea that started it, decide
          who to trust and take your work with you when you leave.
        </p>
        <a className="button green" href="/">
          Enter the flood <Icon name="next" />
        </a>
      </article>
    </main>
  )
}
