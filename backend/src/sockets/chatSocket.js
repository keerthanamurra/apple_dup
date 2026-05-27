const User = require('../models/User');
const Message = require('../models/Message');
const retryQueue = require('../sync/retryQueue');

// Store active nodes in memory
// Key: socket.id
// Value: { socketId, deviceId, name, role, coordinates: [lng, lat], batteryLevel, status, dbId }
const activeNodes = new Map();

// Helper to compute Haversine distance in meters
function getHaversineDistance(coords1, coords2) {
  if (!coords1 || !coords2) return Infinity;
  const [lon1, lat1] = coords1;
  const [lon2, lat2] = coords2;
  const R = 6371e3; // meters
  const phi1 = lat1 * Math.PI / 180;
  const phi2 = lat2 * Math.PI / 180;
  const deltaPhi = (lat2 - lat1) * Math.PI / 180;
  const deltaLambda = (lon2 - lon1) * Math.PI / 180;

  const a = Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
            Math.cos(phi1) * Math.cos(phi2) *
            Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

// Helper to compute RSSI based on distance (300m range threshold)
function getSignalStrength(distance) {
  if (distance <= 0) return -30;
  if (distance >= 300) return -100;
  // Linear scaling from -30 dBm (0m) to -95 dBm (300m)
  const rssi = Math.round(-30 - (65 * (distance / 300)));
  return Math.max(-100, Math.min(-30, rssi));
}

// Find path using BFS (shortest hops)
function findShortestPath(startDeviceId, endDeviceId, nodesMap, isSOS) {
  const nodes = Array.from(nodesMap.values());
  const startNode = nodes.find(n => n.deviceId === startDeviceId);
  const endNode = nodes.find(n => n.deviceId === endDeviceId);
  if (!startNode || !endNode) return null;

  const queue = [[startNode.deviceId]];
  const visited = new Set([startNode.deviceId]);

  while (queue.length > 0) {
    const path = queue.shift();
    const currentId = path[path.length - 1];

    if (currentId === endDeviceId) {
      return path;
    }

    const currentNode = nodes.find(n => n.deviceId === currentId);
    if (!currentNode) continue;

    for (const neighbor of nodes) {
      if (visited.has(neighbor.deviceId)) continue;

      const distance = getHaversineDistance(currentNode.coordinates, neighbor.coordinates);
      if (distance <= 300) {
        // Battery constraint: intermediate nodes must have >= 20% battery unless it's SOS
        if (neighbor.deviceId !== endDeviceId && neighbor.batteryLevel < 20 && !isSOS) {
          continue;
        }

        visited.add(neighbor.deviceId);
        queue.push([...path, neighbor.deviceId]);
      }
    }
  }

  return null;
}

// Send to each node the subset of nodes that are within 300m of them
function broadcastNearbyNodes(io) {
  const nodes = Array.from(activeNodes.values());
  
  for (const [socketId, clientNode] of activeNodes.entries()) {
    const nearby = nodes
      .filter(n => n.deviceId !== clientNode.deviceId)
      .map(n => {
        const dist = getHaversineDistance(clientNode.coordinates, n.coordinates);
        return {
          deviceId: n.deviceId,
          name: n.name,
          role: n.role,
          status: n.status,
          batteryLevel: n.batteryLevel,
          distance: Math.round(dist),
          signalStrength: getSignalStrength(dist),
          lastSeen: Date.now()
        };
      })
      .filter(n => n.distance <= 300)
      .sort((a, b) => a.distance - b.distance);

    io.to(socketId).emit('nearby_nodes', nearby);
  }

  // Also broadcast full mesh topology to the simulator dashboard room
  const edges = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const dist = getHaversineDistance(nodes[i].coordinates, nodes[j].coordinates);
      if (dist <= 300) {
        edges.push({
          from: nodes[i].deviceId,
          to: nodes[j].deviceId,
          distance: Math.round(dist),
          signalStrength: getSignalStrength(dist)
        });
      }
    }
  }

  io.to('simulator').emit('mesh_state', {
    nodes,
    edges,
    queue: retryQueue.getQueue()
  });
}

// Relays a direct message along a calculated route with delays to simulate hops
async function relayMessage(msg, path, io) {
  const messageId = msg.id || Math.random().toString(36).substr(2, 9);
  
  io.to('simulator').emit('routing_started', {
    messageId,
    senderId: msg.senderId,
    receiverId: msg.receiverId,
    path,
    content: msg.content,
    type: msg.type
  });

  // Hops execution
  for (let i = 0; i < path.length - 1; i++) {
    const fromId = path[i];
    const toId = path[i+1];

    // Wait 600ms per hop to simulate propagation delay and allow visual animation
    await new Promise(resolve => setTimeout(resolve, 600));

    // Drain battery of the intermediate relay nodes (not the sender/receiver)
    if (i > 0) {
      const relayNode = Array.from(activeNodes.values()).find(n => n.deviceId === fromId);
      if (relayNode) {
        relayNode.batteryLevel = Math.max(0, relayNode.batteryLevel - 2); // drain 2%
        io.to('simulator').emit('battery_update', {
          deviceId: relayNode.deviceId,
          batteryLevel: relayNode.batteryLevel
        });
      }
    }

    io.to('simulator').emit('packet_hop', {
      messageId,
      from: fromId,
      to: toId,
      hopIndex: i,
      totalHops: path.length - 1
    });
  }

  // Deliver to receiver socket if connected
  const receiverNode = Array.from(activeNodes.values()).find(n => n.deviceId === msg.receiverId);
  if (receiverNode) {
    io.to(receiverNode.socketId).emit('receive_message', {
      clientId: msg.clientId,
      senderId: msg.senderId,
      receiverId: msg.receiverId,
      content: msg.content,
      type: msg.type,
      timestamp: Date.now(),
      synced: true
    });
  }

  // Save to DB if it's a real user message (valid DB object ID formats)
  try {
    const isMongoId = (id) => id && id.length === 24 && /^[0-9a-fA-F]+$/.test(id);
    if (isMongoId(msg.senderId) && isMongoId(msg.receiverId)) {
      await Message.create({
        clientId: msg.clientId || null,
        senderId: msg.senderId,
        receiverId: msg.receiverId,
        type: msg.type || 'direct',
        content: msg.content,
        isDelivered: true,
        deliveredAt: new Date()
      });
    }
  } catch (err) {
    console.error('[Mesh DB Save Error]', err);
  }

  io.to('simulator').emit('packet_delivered', {
    messageId,
    senderId: msg.senderId,
    receiverId: msg.receiverId
  });

  // Re-broadcast state because battery levels changed
  broadcastNearbyNodes(io);
}

// Floods an SOS message to all active nodes
async function floodSOS(msg, io) {
  const messageId = msg.id || Math.random().toString(36).substr(2, 9);
  
  io.to('simulator').emit('sos_flooded', {
    messageId,
    senderId: msg.senderId,
    content: msg.content
  });

  // Deliver to all connected client sockets
  for (const node of activeNodes.values()) {
    if (node.deviceId !== msg.senderId) {
      io.to(node.socketId).emit('receive_message', {
        clientId: msg.clientId,
        senderId: msg.senderId,
        receiverId: null,
        content: msg.content,
        type: 'sos',
        timestamp: Date.now(),
        synced: true
      });
    }
  }

  // Save SOS to MongoDB
  try {
    const isMongoId = (id) => id && id.length === 24 && /^[0-9a-fA-F]+$/.test(id);
    if (isMongoId(msg.senderId)) {
      await Message.create({
        clientId: msg.clientId || null,
        senderId: msg.senderId,
        receiverId: null,
        type: 'sos',
        content: msg.content,
        isDelivered: true,
        deliveredAt: new Date()
      });
    }
  } catch (err) {
    console.error('[Mesh DB Save Error]', err);
  }
}

const initChatSocket = (io) => {
  io.on('connection', (socket) => {
    console.log('✅ User connected to mesh socket:', socket.id);

    // Support joining the simulator room
    socket.on('join_simulator', () => {
      socket.join('simulator');
      console.log('Tactical Simulator joined socket dashboard room.');
      // Immediate state send
      broadcastNearbyNodes(io);
    });

    socket.on('node_join', (data) => {
      activeNodes.set(socket.id, {
        socketId: socket.id,
        deviceId: data.deviceId || 'NODE-' + socket.id.substring(0, 4).toUpperCase(),
        name: data.name || 'Anonymous',
        role: data.role || 'civilian',
        coordinates: data.coordinates || [77.5946, 12.9716],
        batteryLevel: data.batteryLevel !== undefined ? data.batteryLevel : 100,
        status: data.status || 'active',
        dbId: data.dbId || null
      });

      console.log(`Node joined: ${data.name} (${data.deviceId})`);
      
      // Check and forward store-and-forward queue
      retryQueue.checkAndForward(activeNodes, io, findShortestPath, relayMessage);

      broadcastNearbyNodes(io);
    });

    socket.on('node_update', (data) => {
      const node = activeNodes.get(socket.id);
      if (node) {
        if (data.coordinates) node.coordinates = data.coordinates;
        if (data.batteryLevel !== undefined) node.batteryLevel = data.batteryLevel;
        if (data.status) node.status = data.status;
        if (data.name) node.name = data.name;
        if (data.role) node.role = data.role;

        // Check store-and-forward queue since topology changed
        retryQueue.checkAndForward(activeNodes, io, findShortestPath, relayMessage);

        broadcastNearbyNodes(io);
      }
    });

    socket.on('send_message', async (data) => {
      const senderNode = activeNodes.get(socket.id);
      const senderId = senderNode ? senderNode.deviceId : data.senderId;

      const msg = {
        id: data.clientId || Math.random().toString(36).substr(2, 9),
        clientId: data.clientId,
        senderId: senderId,
        receiverId: data.receiverId,
        type: data.type || 'direct',
        content: data.content,
        locationTag: data.locationTag,
        createdAt: Date.now()
      };

      if (msg.type === 'sos' || msg.type === 'broadcast') {
        floodSOS(msg, io);
      } else {
        // Direct message
        const path = findShortestPath(msg.senderId, msg.receiverId, activeNodes, false);

        if (path) {
          relayMessage(msg, path, io);
        } else {
          console.log(`Route partitioned from ${msg.senderId} to ${msg.receiverId}. Enqueueing message.`);
          retryQueue.enqueue(msg, msg.senderId);
          
          io.to('simulator').emit('packet_queued', {
            messageId: msg.id,
            senderId: msg.senderId,
            receiverId: msg.receiverId,
            content: msg.content
          });

          // Also notify sender socket that it's queued
          socket.emit('message_queued', {
            clientId: msg.clientId,
            status: 'queued'
          });

          broadcastNearbyNodes(io);
        }
      }
    });

    socket.on('disconnect', () => {
      const node = activeNodes.get(socket.id);
      if (node) {
        console.log(`❌ Node disconnected: ${node.name} (${node.deviceId})`);
        activeNodes.delete(socket.id);
        broadcastNearbyNodes(io);
      }
    });
  });

  // Periodically broadcast state every 3 seconds to keep discovery active
  setInterval(() => {
    broadcastNearbyNodes(io);
  }, 3000);
};

module.exports = {
  initChatSocket,
  activeNodes,
  getHaversineDistance,
  getSignalStrength,
  findShortestPath
};
