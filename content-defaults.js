// Starting content for the site. The admin panel edits a copy of this stored in the database.
const DEFAULT_CONTENT = {
  contact: {
    phone: "+260 97 855 6160",
    whatsapp: "260978556160",
    email: "ukanidetailstudios@gmail.com",
    address: "Off Mumbwa Road, Lusaka",
    hours: "Mon to Sat, 07:30 to 18:00",
  },
  pricesNote: "Prices in Zambian kwacha. Final price confirmed before we start.",
  payment: "Pay by mobile money or bank transfer. Use the invoice number as the reference.",
  services: [
    { id: "ext", name: "Exterior detail", tag: "", img: "exterior", alt: "Freshly detailed dark blue Mercedes sedan",
      desc: "Hand wash, wheels and tyres, glass and a protective spray wax.", small: 250, large: 350, from: false,
      inc: ["Foam pre-wash and hand wash", "Wheels, tyres and arches", "Streak-free glass", "Spray wax finish"] },
    { id: "int", name: "Interior detail", tag: "", img: "interior", alt: "Cleaned Toyota Land Cruiser dashboard and seats",
      desc: "A deep clean of every surface you touch and sit on.", small: 400, large: 550, from: false,
      inc: ["Full vacuum, boot included", "Seats and carpets shampooed", "Dash, vents and trims cleaned", "Odour treatment"] },
    { id: "full", name: "Full detail", tag: "Most booked", img: "fullsuv", alt: "White Ford Everest after a full detail", pick: true,
      desc: "Our most complete service. Exterior and interior restored together.", small: 650, large: 850, from: false,
      inc: ["Everything in exterior", "Everything in interior", "Clay bar decontamination", "Tyre and trim dressing"] },
    { id: "cer", name: "Paint correction and ceramic", tag: "Best protection", img: "ceramic", alt: "Red bonnet taped in half to show paint correction",
      desc: "One-step machine polish, then a ceramic coating for long-lasting gloss.", small: 3500, large: 4500, from: true,
      inc: ["Full detail included", "One-step paint correction", "Ceramic coating applied", "Aftercare guide"] },
  ],
  faqs: [
    ["Do I need to provide water or power?", "No. The team arrives with water, power and all products. We just need enough space to work around the car."],
    ["How long does a detail take?", "About 1 to 2 hours for an exterior or interior detail, 3 to 4 hours for a full detail, and most of a day for paint correction and ceramic coating."],
    ["Which areas do you cover?", "Lusaka and its surrounding suburbs. Tell us your area when you book and we will confirm."],
    ["What if it rains?", "Interior work goes ahead. For exterior and ceramic work we will move your booking to the next dry slot at no cost."],
    ["How do I pay?", "Mobile money, bank transfer or cash once the job is done and you are happy with it."],
    ["How long does ceramic coating last?", "Typically one to three years, depending on the product, how the car is washed and where it is parked."],
  ],
};
module.exports = { DEFAULT_CONTENT };
