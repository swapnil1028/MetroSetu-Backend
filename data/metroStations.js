// server/data/metroStations.js
// Pune Metro stations with coordinates, lines, and primary exit/pickup landmarks.

const metroStations = [
  // Line 1 (Aqua): Vanaz to Ramwadi
  { name: "Vanaz", line: "Aqua Line", lat: 18.5074, lng: 73.8077, exits: ["Vanaz Main Gate (Paud Rd)", "Kothrud Depot Side"] },
  { name: "Anand Nagar", line: "Aqua Line", lat: 18.5132, lng: 73.8095, exits: ["Anand Nagar Gate A", "Paud Road Bus Stop"] },
  { name: "Ideal Colony", line: "Aqua Line", lat: 18.5175, lng: 73.8123, exits: ["Ideal Colony Exit", "MIT College Road Side"] },
  { name: "Nal Stop", line: "Aqua Line", lat: 18.5201, lng: 73.8155, exits: ["Nal Stop Chowk", "Law College Rd Exit"] },
  { name: "Garware College", line: "Aqua Line", lat: 18.5224, lng: 73.8182, exits: ["Karve Road Gate", "Garware Main Entrance"] },
  { name: "Deccan Gymkhana", line: "Aqua Line", lat: 18.5198, lng: 73.8283, exits: ["JM Road Exit", "Sambhaji Park Gate"] },
  { name: "Chhatrapati Sambhaji Udyan", line: "Aqua Line", lat: 18.5216, lng: 73.8325, exits: ["Udyan Main Gate", "FC Road Side"] },
  { name: "PMC", line: "Aqua Line", lat: 18.5231, lng: 73.8521, exits: ["PMC Bhavan Gate", "Shivaji Bridge Side"] },
  { name: "Civil Court", line: "Interchange (Purple & Aqua)", lat: 18.5282, lng: 73.8567, exits: ["Civil Court Gate A", "Nyaymurti Ranade Path"] },
  { name: "Mangalwar Peth", line: "Aqua Line", lat: 18.5310, lng: 73.8632, exits: ["Mangalwar Peth Gate", "RTO Side"] },
  { name: "Pune Railway Station", line: "Aqua Line", lat: 18.5286, lng: 73.8740, exits: ["Main Railway Concourse", "Alankar Cinema Side"] },
  { name: "Bund Garden", line: "Aqua Line", lat: 18.5315, lng: 73.8745, exits: ["Bund Garden Road Exit", "Wadia College Side"] },
  { name: "Yerawada", line: "Aqua Line", lat: 18.5448, lng: 73.8890, exits: ["Nagar Road Exit", "Golf Course Side"] },
  { name: "Kalyani Nagar", line: "Aqua Line", lat: 18.5525, lng: 73.9010, exits: ["Kalyani Nagar Gate", "Aga Khan Bridge Side"] },
  { name: "Ramwadi", line: "Aqua Line", lat: 18.5630, lng: 73.9195, exits: ["Ramwadi Terminal Gate", "Viman Nagar Feeder Bay"] },

  // Line 2 (Purple): PCMC to Swargate
  { name: "PCMC", line: "Purple Line", lat: 18.6280, lng: 73.7997, exits: ["PCMC Bhavan Gate", "Old Mumbai-Pune Hwy"] },
  { name: "Sant Tukaram Nagar", line: "Purple Line", lat: 18.6232, lng: 73.8045, exits: ["Vallabhnagar Bus Stand Side", "YCM Hospital Exit"] },
  { name: "Bhosari", line: "Purple Line", lat: 18.6268, lng: 73.8315, exits: ["Nashik Phata Flyover Side", "MIDC Gate"] },
  { name: "Kasarwadi", line: "Purple Line", lat: 18.6072, lng: 73.8156, exits: ["Kasarwadi Railway Exit", "Highway Auto Stand"] },
  { name: "Phugewadi", line: "Purple Line", lat: 18.5945, lng: 73.8084, exits: ["Phugewadi Gate", "Dapodi Bridge Side"] },
  { name: "Dapodi", line: "Purple Line", lat: 18.5848, lng: 73.8305, exits: ["Dapodi Station Gate", "CME Road Exit"] },
  { name: "Bopodi", line: "Purple Line", lat: 18.5740, lng: 73.8440, exits: ["Bopodi Chowk Exit", "Khadki Side"] },
  { name: "Shivajinagar", line: "Purple Line", lat: 18.5314, lng: 73.8506, exits: ["COEP / Shimla Office Gate", "Wakdewadi Side"] },
  { name: "Civil Court (Interchange)", line: "Interchange (Purple & Aqua)", lat: 18.5282, lng: 73.8567, exits: ["Interchange Concourse", "Court Road Exit"] },
  { name: "Budhwar Peth", line: "Purple Line", lat: 18.5178, lng: 73.8573, exits: ["Kasba Peth Gate", "Laxmi Road Side"] },
  { name: "Mandai", line: "Purple Line", lat: 18.5134, lng: 73.8560, exits: ["Mahatma Phule Mandai Gate", "Shukrawar Peth Side"] },
  { name: "Swargate", line: "Purple Line", lat: 18.5018, lng: 73.8585, exits: ["Swargate PMPML Hub Gate", "Satara Road Auto Bay"] },

  // Line 3 (Pink Line): Hinjewadi Phase III (Megapolis Circle) to Civil Court
  { name: "Megapolis Circle", line: "Pink Line", lat: 18.5798, lng: 73.6845, exits: ["Megapolis Phase 3 Gate", "TCS Hinjewadi Side"] },
  { name: "Quadron", line: "Pink Line", lat: 18.5835, lng: 73.6912, exits: ["Quadron Business Park Gate", "Phase 3 Main Road"] },
  { name: "Dohler", line: "Pink Line", lat: 18.5868, lng: 73.6980, exits: ["Dohler Gate", "Phase 2 Connector"] },
  { name: "Infosys Phase II", line: "Pink Line", lat: 18.5892, lng: 73.7065, exits: ["Infosys Phase 2 Gate", "IT Park Bay"] },
  { name: "Wipro Phase II", line: "Pink Line", lat: 18.5910, lng: 73.7138, exits: ["Wipro Circle Exit", "Phase 2 Road"] },
  { name: "Pall India", line: "Pink Line", lat: 18.5918, lng: 73.7215, exits: ["Pall India Gate", "Hinjewadi Phase 1 Link"] },
  { name: "Shivaji Chowk", line: "Pink Line", lat: 18.5912, lng: 73.7320, exits: ["Shivaji Chowk Hinjewadi", "Phase 1 Auto Stand"] },
  { name: "Hinjewadi", line: "Pink Line", lat: 18.5915, lng: 73.7389, exits: ["Hinjewadi Main Gate", "Wakad-Hinjewadi Flyover"] },
  { name: "Wakad Chowk", line: "Pink Line", lat: 18.5942, lng: 73.7580, exits: ["Wakad Chowk Exit", "Mumbai-Bangalore Hwy Side"] },
  { name: "Balewadi Stadium", line: "Pink Line", lat: 18.5765, lng: 73.7638, exits: ["Shree Shiv Chhatrapati Sports Complex", "Mahalunge Side"] },
  { name: "NICMAR", line: "Pink Line", lat: 18.5718, lng: 73.7705, exits: ["NICMAR Gate", "Balewadi High Street Side"] },
  { name: "Ramnagar", line: "Pink Line", lat: 18.5685, lng: 73.7765, exits: ["Ramnagar Balewadi Exit", "Baner Link Road"] },
  { name: "Laxmi Nagar", line: "Pink Line", lat: 18.5655, lng: 73.7822, exits: ["Laxmi Nagar Balewadi", "Baner Side"] },
  { name: "Balewadi Phata", line: "Pink Line", lat: 18.5612, lng: 73.7888, exits: ["Balewadi Phata Chowk", "Baner Road Exit"] },
  { name: "Baner Gaon", line: "Pink Line", lat: 18.5582, lng: 73.7945, exits: ["Baner Gaon Gate", "Sus Road Side"] },
  { name: "Baner", line: "Pink Line", lat: 18.5558, lng: 73.8012, exits: ["Baner Main Road", "Pashan Link Side"] },
  { name: "Krishi Anusandhan", line: "Pink Line", lat: 18.5512, lng: 73.8125, exits: ["Aundh-Baner Link", "ICAR Gate"] },
  { name: "Sakal Nagar", line: "Pink Line", lat: 18.5468, lng: 73.8215, exits: ["Sakal Nagar Gate", "Aundh Road Side"] },
  { name: "University", line: "Pink Line", lat: 18.5425, lng: 73.8295, exits: ["Savitribai Phule Pune University Gate", "Ganeshkhind Road"] },
  { name: "RBI", line: "Pink Line", lat: 18.5378, lng: 73.8385, exits: ["RBI Quarter Gate", "Senapati Bapat Road Side"] },
  { name: "Agriculture College", line: "Pink Line", lat: 18.5345, lng: 73.8442, exits: ["Agriculture College Gate", "Shivajinagar Link"] },
];

module.exports = { metroStations };
